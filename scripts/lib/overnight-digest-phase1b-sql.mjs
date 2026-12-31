/**
 * scripts/lib/overnight-digest-phase1b-sql.mjs
 *
 * Stage 8 Overnight Digest Phase 1B SQL telemetry collectors (`<= 240/418 NL`, 0 SCCs):
 *   1. Run-scoped `daily_pulse_manifest` & `daily_pulse_resume_count` (`collectPhase1BTelemetry`)
 *   2. Today's stamped unhydratable stubs (`collectPhase1BStampedStubTelemetry`)
 *   3. Current-train vs stale prior-train `public.phase1b_work_batches` orphans (`collectPhase1BWorkBatchOrphans`)
 */

import { isFatalPgSqlError } from '../../src/db/retry.mjs';
import { liveMasterPinPredicateSql } from '../../src/lib/live-pin-sql.mjs';
import { makeRawSqlFragment } from '../../src/lib/sql-guards.mjs';
import { TRENDS_CACHE_KINDS } from '../../src/lib/trends-cache-kinds.mjs';
import { getSystemSettings, resolveEffectiveDailyFreshnessCap } from '../../src/modules/system/system-settings-store.mjs';
import { parseJsonObject, toIsoOrNull, toTimestampMs } from '../../src/utils.mjs';
import { redactSecrets } from '../../src/http/security-and-response.mjs';
import { countDueVelocityPins } from './keyword-fleet-resume.mjs';

const VALID_STAGE_RESULTS = new Set(['success', 'failure', 'cancelled', 'skipped']);
const RUN_FENCE_GRACE_MS = 60_000;

const normalizeStageResult = (raw) => { const c = String(raw ?? '').trim().toLowerCase(); return VALID_STAGE_RESULTS.has(c) ? c : 'unknown'; };
const toNonNegInt = (v) => (typeof v === 'boolean' ? 0 : (Number.isFinite(Number(v)) && Number(v) > 0 ? Math.trunc(Number(v)) : 0));
const toSafeBigIntNumber = (v) => (typeof v === 'boolean' ? 0 : (Number.isFinite(Number(v)) && Number(v) >= 0 ? Math.trunc(Number(v)) : 0));
const parseExplicitBoolOrNull = (v) => (typeof v === 'boolean' ? v : (String(v ?? '').trim().toLowerCase() === 'true' ? true : (String(v ?? '').trim().toLowerCase() === 'false' ? false : null)));
const hasCanonicalManifestMetadata = (p) => (p.version !== undefined || p.mode !== undefined || p.target_utc_date !== undefined || p.trigger_source !== undefined || p.scope_key !== undefined || p.workspace_id !== undefined || p.phase1b_pin_count !== undefined || p.github_run_id !== undefined);

function parseExplicitNonNegIntOrNull(val) {
  if (val === undefined || val === null || typeof val === 'boolean') return null;
  if (typeof val === 'number') return Number.isInteger(val) && val >= 0 ? val : null;
  const trimmed = String(val).trim();
  return /^\d+$/.test(trimmed) && Number.isSafeInteger(Number(trimmed)) ? Number(trimmed) : null;
}

function firstFiniteTimestampMs(...candidates) {
  for (const c of candidates) { const ms = toTimestampMs(c); if (Number.isFinite(ms)) return ms; }
  return Number.NaN;
}

function extractResumePayloadRemainingDue(resumePayload, workspaceId) {
  if (!resumePayload) return 0;
  const byScope = (resumePayload.last_remaining_by_scope && typeof resumePayload.last_remaining_by_scope === 'object') ? resumePayload.last_remaining_by_scope : {};
  if (workspaceId !== null) {
    const prefix = `w${workspaceId}:`;
    const scopedVals = Object.entries(byScope).filter(([k]) => k.startsWith(prefix)).map(([, v]) => toNonNegInt(v));
    const fallbackTop = String(resumePayload.scope_key || '').startsWith(prefix) ? Math.max(toNonNegInt(resumePayload.remaining_due), toNonNegInt(resumePayload.last_remaining_due)) : 0;
    return Math.max(fallbackTop, ...scopedVals, 0);
  }
  return Math.max(toNonNegInt(resumePayload.remaining_due), toNonNegInt(resumePayload.last_remaining_due), ...Object.values(byScope).map((v) => toNonNegInt(v)), 0);
}

export async function collectPhase1BTelemetry(sql, { utcDate, workspaceId, githubRunId = null, runStartedAt = '', env, warnings }) {
  const stagePasses = [
    { result: normalizeStageResult(env?.STAGE1_RESULT), needsResume: parseExplicitBoolOrNull(env?.STAGE1_NEEDS_RESUME), remDue: parseExplicitNonNegIntOrNull(env?.STAGE1_REMAINING_DUE) },
    { result: normalizeStageResult(env?.STAGE1A_P2_RESULT), needsResume: parseExplicitBoolOrNull(env?.STAGE1A_P2_NEEDS_RESUME), remDue: parseExplicitNonNegIntOrNull(env?.STAGE1A_P2_REMAINING_DUE) },
    { result: normalizeStageResult(env?.STAGE1A_P3_RESULT), needsResume: parseExplicitBoolOrNull(env?.STAGE1A_P3_NEEDS_RESUME), remDue: parseExplicitNonNegIntOrNull(env?.STAGE1A_P3_REMAINING_DUE) },
    { result: normalizeStageResult(env?.STAGE1P2_RESULT), needsResume: parseExplicitBoolOrNull(env?.STAGE1P2_NEEDS_RESUME), remDue: parseExplicitNonNegIntOrNull(env?.STAGE1P2_REMAINING_DUE) },
    { result: normalizeStageResult(env?.STAGE1P3_RESULT), needsResume: parseExplicitBoolOrNull(env?.STAGE1P3_NEEDS_RESUME), remDue: parseExplicitNonNegIntOrNull(env?.STAGE1P3_REMAINING_DUE) }
  ];
  const executedPasses = stagePasses.filter((p) => p.result === 'success' || p.result === 'failure');
  const stage1Ran = normalizeStageResult(env?.STAGE0_RESULT) !== 'failure' && stagePasses[0].result !== 'skipped' && executedPasses.length > 0;
  const terminalPass = executedPasses.length > 0 ? executedPasses[executedPasses.length - 1] : null;
  const terminalNeedsResumeExplicit = terminalPass ? terminalPass.needsResume : null;
  const terminalNeedsResume = terminalNeedsResumeExplicit === true;
  const terminalEnvRemainingDue = [...executedPasses].reverse().find((p) => p.remDue !== null)?.remDue ?? stagePasses[0].remDue;
  const terminalPassResult = terminalPass ? terminalPass.result : stagePasses[0].result;
  const expectedPassCount = Math.max(1, executedPasses.length);
  const terminalResumePassConfirmedZero = Boolean(
    stagePasses.slice(1).some((p) => p.result === 'success' || p.result === 'failure')
    && !stagePasses.slice(1).some((p) => p.result === 'cancelled')
    && terminalPassResult === 'success' && terminalNeedsResumeExplicit === false && terminalEnvRemainingDue === 0
  );

  const base = {
    manifest_count: 0, latest_transient_deferred: 0, total_transient_deferred: 0, recovered_transient_deferred: 0,
    remaining_due: terminalEnvRemainingDue ?? 0, soft_wall_clock_hit: false, pidgets_deferred: 0,
    latest_stamped_stubs: 0, total_stamped_stubs: 0, latest_same_day_attempt_skipped: 0, total_same_day_attempt_skipped: 0,
    stage1_needs_resume: stagePasses[0].needsResume === true, stage1a_p2_needs_resume: stagePasses[1].needsResume === true,
    stage1a_p3_needs_resume: stagePasses[2].needsResume === true, stage1p2_needs_resume: stagePasses[3].needsResume === true,
    stage1p3_needs_resume: stagePasses[4].needsResume === true, terminal_needs_resume: terminalNeedsResume
  };
  if (typeof sql !== 'function') { base.pidgets_deferred = toNonNegInt(env?.STAGE1_PIDGETS_DEFERRED); return base; }

  const cleanRunId = String(githubRunId ?? env?.GITHUB_RUN_ID ?? '').trim();
  const cleanRunStartedIso = toIsoOrNull(runStartedAt || env?.PREFLIGHT_RUN_STARTED_AT);
  const runCutoffMs = cleanRunStartedIso !== null ? (Date.parse(cleanRunStartedIso) - RUN_FENCE_GRACE_MS) : null;

  try {
    const manifestKind = TRENDS_CACHE_KINDS.DAILY_PULSE_MANIFEST;
    const resumeKind = TRENDS_CACHE_KINDS.DAILY_PULSE_RESUME_COUNT;
    const manifestKindSql = makeRawSqlFragment(sql, `'${manifestKind}'`);
    const resumeKindSql = makeRawSqlFragment(sql, `'${resumeKind}'`);
    const resumeKey = `${resumeKind}:${utcDate}`;
    const expectedScopeKey = workspaceId !== null ? `w${workspaceId}:global` : 'wall:global';
    const [keySuffixPattern, keyInfixPattern] = [`%:${utcDate}`, `%:${utcDate}:%`];
    const tsFenceSql = cleanRunStartedIso !== null
      ? sql`(COALESCE(CASE WHEN COALESCE(payload->>'created_at', '') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T' THEN (payload->>'created_at')::timestamptz ELSE NULL END, updated_at) >= (${cleanRunStartedIso}::timestamptz - INTERVAL '60 seconds'))`
      : sql`TRUE`;
    const runFenceSql = (cleanRunStartedIso !== null || cleanRunId !== '')
      ? sql`AND (CASE WHEN ${cleanRunId}::text <> '' AND NULLIF(BTRIM(COALESCE(payload->>'github_run_id', '')), '') IS NOT NULL
          THEN BTRIM(payload->>'github_run_id') = ${cleanRunId}::text
          ELSE ${tsFenceSql}
        END)`
      : sql``;

    const rows = await sql`
      (
        SELECT cache_kind, filter_key, payload, updated_at FROM public.trends_cache
        WHERE country = 'GL' AND expires_at > NOW() AND cache_kind = ${manifestKindSql}
          AND (NULLIF(BTRIM(COALESCE(payload->>'trigger_source', '')), '') IS NULL OR LOWER(BTRIM(COALESCE(payload->>'trigger_source', ''))) = 'overnight')
          AND (NULLIF(BTRIM(COALESCE(payload->>'scope_key', '')), '') IS NULL OR BTRIM(COALESCE(payload->>'scope_key', '')) = ${expectedScopeKey})
          AND (CASE WHEN ${workspaceId}::int IS NULL THEN NULLIF(BTRIM(COALESCE(payload->>'workspace_id', '')), '') IS NULL ELSE BTRIM(COALESCE(payload->>'workspace_id', '')) = (${workspaceId}::int)::text END)
          AND (NULLIF(BTRIM(COALESCE(payload->>'target_utc_date', '')), '') = ${utcDate}
            OR (NULLIF(BTRIM(COALESCE(payload->>'target_utc_date', '')), '') IS NULL
                AND (filter_key LIKE ${keySuffixPattern} OR filter_key LIKE ${keyInfixPattern} OR (updated_at AT TIME ZONE 'UTC')::date = ${utcDate}::date)))
          ${runFenceSql}
        ORDER BY updated_at DESC LIMIT 25
      )
      UNION ALL
      (
        SELECT cache_kind, filter_key, payload, updated_at FROM public.trends_cache
        WHERE country = 'GL' AND expires_at > NOW() AND cache_kind = ${resumeKindSql} AND filter_key = ${resumeKey} LIMIT 1
      );`;
    const manifests = [];
    let resumePayload = null;
    for (const row of Array.isArray(rows) ? rows : []) {
      const payload = parseJsonObject(row?.payload, { fallback: null });
      if (!payload) continue;
      if (row.cache_kind === manifestKind) {
        const pTargetDate = String(payload.target_utc_date || '').trim();
        if (/^\d{4}-\d{2}-\d{2}$/.test(pTargetDate) && pTargetDate !== utcDate) continue;
        const pTrigger = payload.trigger_source !== undefined && payload.trigger_source !== null ? String(payload.trigger_source).trim().toLowerCase() : '';
        if (pTrigger && pTrigger !== 'overnight') continue;
        const pScope = payload.scope_key !== undefined && payload.scope_key !== null ? String(payload.scope_key).trim() : '';
        if (pScope && pScope !== expectedScopeKey) continue;
        const rawWid = payload.workspace_id !== null && payload.workspace_id !== undefined ? String(payload.workspace_id).trim() : '';
        if ((rawWid !== '' ? Number(rawWid) : null) !== workspaceId) continue;
        const pRunId = payload.github_run_id !== null && payload.github_run_id !== undefined ? String(payload.github_run_id).trim() : '';
        if (pRunId && cleanRunId) {
          if (pRunId !== cleanRunId) continue;
        } else if (runCutoffMs !== null) {
          const payloadTsMs = firstFiniteTimestampMs(payload.created_at, payload.transient_deferred_at, payload.soft_wall_clock_at);
          const effectiveTsMs = Number.isFinite(payloadTsMs) ? payloadTsMs : (hasCanonicalManifestMetadata(payload) ? toTimestampMs(row?.updated_at) : Number.NaN);
          if (Number.isFinite(effectiveTsMs) && effectiveTsMs < runCutoffMs) continue;
        }
        manifests.push(payload);
      } else if (row.cache_kind === resumeKind && !resumePayload) {
        resumePayload = payload;
      }
    }
    base.manifest_count = manifests.length;
    if (manifests.length > 0) {
      base.latest_transient_deferred = toNonNegInt(manifests[0]?.transient_deferred_count);
      base.soft_wall_clock_hit = Boolean(manifests[0]?.soft_wall_clock_hit === true);
      base.total_transient_deferred = manifests.reduce((s, m) => s + toNonNegInt(m?.transient_deferred_count), 0);
      base.latest_stamped_stubs = toNonNegInt(manifests[0]?.stamped_stub_count);
      base.total_stamped_stubs = manifests.reduce((s, m) => s + toNonNegInt(m?.stamped_stub_count), 0);
      base.latest_same_day_attempt_skipped = toNonNegInt(manifests[0]?.same_day_attempt_skipped_count);
      base.total_same_day_attempt_skipped = manifests.reduce((s, m) => s + toNonNegInt(m?.same_day_attempt_skipped_count), 0);
    }
    if (terminalEnvRemainingDue !== null) {
      base.remaining_due = terminalEnvRemainingDue;
    } else if (stage1Ran) {
      const sysSettings = await getSystemSettings(sql);
      const enforceDailyFreshnessCap = resolveEffectiveDailyFreshnessCap(sysSettings, { env });
      try {
        base.remaining_due = toNonNegInt(await countDueVelocityPins(sql, {
          todayUtcIso: utcDate, workspaceId, enforceDailyFreshnessCap, runStartedAt: cleanRunStartedIso
        }));
      } catch (liveErr) {
        if (isFatalPgSqlError(liveErr)) throw liveErr;
        warnings.push(`phase1b_live_remaining_due: ${redactSecrets(liveErr?.message || String(liveErr)).slice(0, 180)}`);
        if (resumePayload) base.remaining_due = extractResumePayloadRemainingDue(resumePayload, workspaceId);
      }
    } else if (resumePayload) {
      base.remaining_due = extractResumePayloadRemainingDue(resumePayload, workspaceId);
    }
    const terminalManifestHasOwnDeferrals = manifests.length >= expectedPassCount && base.latest_transient_deferred > 0;
    const effectiveLatestDeferred = (terminalResumePassConfirmedZero && !terminalManifestHasOwnDeferrals) ? 0 : base.latest_transient_deferred;
    base.pidgets_deferred = Math.max(effectiveLatestDeferred, toNonNegInt(env?.STAGE1_PIDGETS_DEFERRED));
    base.recovered_transient_deferred = (base.pidgets_deferred === 0 && !base.terminal_needs_resume && base.total_transient_deferred > 0) ? base.total_transient_deferred : 0;
    return base;
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    warnings.push(`phase1b_telemetry: ${redactSecrets(err?.message || String(err)).slice(0, 180)}`);
    return base;
  }
}

export async function collectPhase1BStampedStubTelemetry(sql, { utcDate, workspaceId, warnings }) {
  const base = { stamped_stubs_today: 0 };
  if (typeof sql !== 'function') return base;
  try {
    const livePinSql = liveMasterPinPredicateSql(sql, 'ump');
    const wsFilterSql = workspaceId !== null
      ? sql`AND (EXISTS (SELECT 1 FROM public.keyword_serp_positions ksp WHERE ksp.workspace_id = ${workspaceId}::int AND ksp.pin_id = ump.pin_id)
          OR EXISTS (SELECT 1 FROM public.campaign_tracked_pins ctp WHERE ctp.workspace_id = ${workspaceId}::int AND ctp.pin_id = ump.pin_id)
          OR EXISTS (SELECT 1 FROM public.workspace_watchlist ww WHERE ww.workspace_id = ${workspaceId}::int AND ww.entity_type = 'pin' AND ww.entity_key = ump.pin_id)
          OR EXISTS (SELECT 1 FROM public.workspace_newborn_pins wnp WHERE wnp.workspace_id = ${workspaceId}::int AND wnp.pin_id = ump.pin_id)
          OR EXISTS (SELECT 1 FROM public.workspace_creator_tracked_pins wctp WHERE wctp.workspace_id = ${workspaceId}::int AND wctp.pin_id = ump.pin_id)
          OR EXISTS (SELECT 1 FROM public.competitor_board_pins cbp INNER JOIN public.competitor_profiles cp ON cp.id = cbp.competitor_id INNER JOIN public.workspace_watchlist ww ON ww.workspace_id = ${workspaceId}::int AND ww.entity_type = 'creator' AND ww.entity_key = cp.username WHERE cbp.pin_id = ump.pin_id))`
      : sql``;
    const rows = await sql`
      SELECT COUNT(*)::int AS stamped_stubs_today FROM public.universal_master_pins ump
      WHERE ${livePinSql} AND (ump.save_count IS NULL OR ump.is_hydrated = FALSE)
        AND COALESCE(ump.metadata->>'hydration_attempted_utc', '') >= ${utcDate} ${wsFilterSql};`;
    return { stamped_stubs_today: toNonNegInt(rows?.[0]?.stamped_stubs_today) };
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    warnings.push(`phase1b_stamped_stub_telemetry: ${redactSecrets(err?.message || String(err)).slice(0, 180)}`);
    return base;
  }
}

export async function collectPhase1BWorkBatchOrphans(sql, { utcDate, workspaceId = null, runStartedAt = '', warnings = [] } = {}) {
  const base = { current_unfinished_batches: 0, current_unfinished_pins: 0, current_seeding_incomplete: 0, current_run_keys: [], stale_unfinished_batches: 0, stale_unfinished_pins: 0 };
  if (typeof sql !== 'function') return base;
  const cleanRunStartedIso = toIsoOrNull(runStartedAt);
  try {
    const curPred = () => (cleanRunStartedIso !== null ? sql`created_at >= (${cleanRunStartedIso}::timestamptz - INTERVAL '60 seconds')` : sql`(created_at AT TIME ZONE 'UTC')::date = ${utcDate}::date`);
    const stalePred = () => (cleanRunStartedIso !== null ? sql`created_at < (${cleanRunStartedIso}::timestamptz - INTERVAL '60 seconds')` : sql`FALSE`);
    const rows = await sql`
      SELECT
        COUNT(*) FILTER (WHERE batch_no >= 0 AND status IN ('pending', 'claimed', 'failed') AND ${curPred()})::int AS current_unfinished_batches,
        COALESCE(SUM(COALESCE(cardinality(pin_ids), 0)) FILTER (WHERE batch_no >= 0 AND status IN ('pending', 'claimed', 'failed') AND ${curPred()}), 0)::bigint AS current_unfinished_pins,
        COUNT(*) FILTER (WHERE batch_no = -1 AND status = 'seeding' AND ${curPred()})::int AS current_seeding_incomplete,
        COALESCE(ARRAY_AGG(DISTINCT run_key::text ORDER BY run_key::text) FILTER (WHERE ${curPred()}), ARRAY[]::text[]) AS current_run_keys,
        COUNT(*) FILTER (WHERE ${stalePred()})::int AS stale_unfinished_batches,
        COALESCE(SUM(COALESCE(cardinality(pin_ids), 0)) FILTER (WHERE batch_no >= 0 AND status IN ('pending', 'claimed', 'failed') AND ${stalePred()}), 0)::bigint AS stale_unfinished_pins
      FROM public.phase1b_work_batches
      WHERE (${workspaceId}::int IS NULL OR workspace_id = ${workspaceId}::int)
        AND ((batch_no >= 0 AND status IN ('pending', 'claimed', 'failed')) OR (batch_no = -1 AND status = 'seeding'));`;
    const row = Array.isArray(rows) ? rows[0] : null;
    if (!row || typeof row !== 'object') return base;
    return {
      current_unfinished_batches: toNonNegInt(row.current_unfinished_batches), current_unfinished_pins: toSafeBigIntNumber(row.current_unfinished_pins),
      current_seeding_incomplete: toNonNegInt(row.current_seeding_incomplete),
      current_run_keys: Array.isArray(row.current_run_keys) ? row.current_run_keys.map((k) => String(k || '').trim()).filter(Boolean).slice(0, 10) : [],
      stale_unfinished_batches: toNonNegInt(row.stale_unfinished_batches), stale_unfinished_pins: toSafeBigIntNumber(row.stale_unfinished_pins)
    };
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    warnings.push(`phase1b_work_batches_telemetry: ${redactSecrets(err?.message || String(err)).slice(0, 180)}`);
    return base;
  }
}
