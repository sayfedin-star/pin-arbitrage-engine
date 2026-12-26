/**
 * scripts/lib/overnight-digest-queries.mjs
 *
 * Extracted Stage 8 Overnight Digest live PG16 SQL telemetry collectors (`< 330 NL`, 0 SCCs):
 *   1. Phase 1B `PidgetsDeferred` manifests & resume counter (preserving PR #50 `STAGE1P3_*` logic)
 *   2. `workspace_cookie_pool` observability health & today's daily requests (ZERO `daily_cap`)
 *   3. Phase 1A Auth-SERP coverage scoped strictly to cookie-enabled workspaces (`enabled_cookies > 0`)
 *   4. PG16 database & top-10 public base table sizes + delta vs latest prior overnight digest
 */

import { isFatalPgSqlError } from '../../src/db/retry.mjs';
import { liveMasterPinPredicateSql } from '../../src/lib/live-pin-sql.mjs';
import { parseJsonObject, roundTo } from '../../src/utils.mjs';
import { redactSecrets } from '../../src/http/security-and-response.mjs';
import { readLatestPreviousOvernightDigest } from '../../src/modules/overnight/overnight-state-store.mjs';

const VALID_STAGE_RESULTS = new Set(['success', 'failure', 'cancelled', 'skipped']);

function normalizeStageResult(raw) {
  const clean = String(raw ?? '').trim().toLowerCase();
  return VALID_STAGE_RESULTS.has(clean) ? clean : 'unknown';
}

function toNonNegInt(val) {
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
}

function toSafeBigIntNumber(val) {
  const n = Number(val);
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : 0;
}

function parseExplicitNonNegIntOrNull(val) {
  if (val === undefined || val === null || typeof val === 'boolean') return null;
  if (typeof val === 'number') return Number.isInteger(val) && val >= 0 ? val : null;
  const trimmed = String(val).trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const n = Number(trimmed);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

function parseExplicitBoolOrNull(val) {
  if (typeof val === 'boolean') return val;
  const clean = String(val ?? '').trim().toLowerCase();
  if (clean === 'true') return true;
  if (clean === 'false') return false;
  return null;
}

export async function collectPhase1BTelemetry(sql, { utcDate, workspaceId, env, warnings }) {
  const s1Result = normalizeStageResult(env?.STAGE1_RESULT);
  const s1p2Result = normalizeStageResult(env?.STAGE1P2_RESULT);
  const s1p3Result = normalizeStageResult(env?.STAGE1P3_RESULT);
  const stage1NeedsResumeExplicit = parseExplicitBoolOrNull(env?.STAGE1_NEEDS_RESUME);
  const stage1p2NeedsResumeExplicit = parseExplicitBoolOrNull(env?.STAGE1P2_NEEDS_RESUME);
  const stage1p3NeedsResumeExplicit = parseExplicitBoolOrNull(env?.STAGE1P3_NEEDS_RESUME);
  const stage1NeedsResume = stage1NeedsResumeExplicit === true;
  const stage1p2NeedsResume = stage1p2NeedsResumeExplicit === true;
  const stage1p3NeedsResume = stage1p3NeedsResumeExplicit === true;
  const s1p3Ran = s1p3Result === 'success' || s1p3Result === 'failure';
  const s1p2Ran = s1p2Result === 'success' || s1p2Result === 'failure';
  const s1Ran = s1Result === 'success' || s1Result === 'failure';
  const terminalNeedsResumeExplicit = s1p3Ran
    ? stage1p3NeedsResumeExplicit
    : (s1p2Ran ? stage1p2NeedsResumeExplicit : (s1Ran ? stage1NeedsResumeExplicit : null));
  const terminalNeedsResume = terminalNeedsResumeExplicit === true;
  const terminalEnvRemainingDue = s1p3Ran
    ? parseExplicitNonNegIntOrNull(env?.STAGE1P3_REMAINING_DUE)
    : (s1p2Ran
      ? parseExplicitNonNegIntOrNull(env?.STAGE1P2_REMAINING_DUE)
      : parseExplicitNonNegIntOrNull(env?.STAGE1_REMAINING_DUE));
  const terminalPassResult = s1p3Ran ? s1p3Result : (s1p2Ran ? s1p2Result : s1Result);
  const expectedPassCount = s1p3Ran ? 3 : (s1p2Ran ? 2 : 1);
  const terminalResumePassConfirmedZero = Boolean(
    (s1p3Ran || s1p2Ran) &&
    s1p3Result !== 'cancelled' &&
    s1p2Result !== 'cancelled' &&
    s1p3Result !== 'failure' &&
    s1p2Result !== 'failure' &&
    terminalPassResult === 'success' &&
    terminalNeedsResumeExplicit === false &&
    terminalEnvRemainingDue === 0
  );

  const base = {
    manifest_count: 0, latest_transient_deferred: 0, total_transient_deferred: 0,
    recovered_transient_deferred: 0, remaining_due: terminalEnvRemainingDue ?? 0,
    soft_wall_clock_hit: false, pidgets_deferred: 0,
    latest_stamped_stubs: 0, total_stamped_stubs: 0,
    latest_same_day_attempt_skipped: 0, total_same_day_attempt_skipped: 0,
    stage1_needs_resume: stage1NeedsResume, stage1p2_needs_resume: stage1p2NeedsResume,
    stage1p3_needs_resume: stage1p3NeedsResume, terminal_needs_resume: terminalNeedsResume
  };
  if (typeof sql !== 'function') {
    base.pidgets_deferred = Math.max(base.remaining_due, toNonNegInt(env?.STAGE1_PIDGETS_DEFERRED));
    return base;
  }
  try {
    const resumeKey = `daily_pulse_resume_count:${utcDate}`;
    const keySuffixPattern = `%:${utcDate}`;
    const keyInfixPattern = `%:${utcDate}:%`;
    const rows = await sql`
      SELECT cache_kind, filter_key, payload, updated_at
      FROM public.trends_cache
      WHERE country = 'GL'
        AND (
          (
            cache_kind = 'daily_pulse_manifest'
            AND (
              NULLIF(BTRIM(COALESCE(payload->>'target_utc_date', '')), '') = ${utcDate}
              OR (
                NULLIF(BTRIM(COALESCE(payload->>'target_utc_date', '')), '') IS NULL
                AND (
                  filter_key LIKE ${keySuffixPattern}
                  OR filter_key LIKE ${keyInfixPattern}
                  OR (updated_at AT TIME ZONE 'UTC')::date = ${utcDate}::date
                )
              )
            )
          )
          OR (cache_kind = 'daily_pulse_resume_count' AND filter_key = ${resumeKey})
        )
      ORDER BY updated_at DESC
      LIMIT 25;
    `;
    const manifests = [];
    let resumePayload = null;
    for (const row of Array.isArray(rows) ? rows : []) {
      const payload = parseJsonObject(row?.payload, { fallback: null });
      if (!payload) continue;
      if (row.cache_kind === 'daily_pulse_manifest') {
        const pTargetDate = String(payload.target_utc_date || '').trim();
        if (/^\d{4}-\d{2}-\d{2}$/.test(pTargetDate) && pTargetDate !== utcDate) continue;
        const pWid = payload.workspace_id !== null && payload.workspace_id !== undefined ? Number(payload.workspace_id) : null;
        if (workspaceId !== null && pWid !== null && pWid !== workspaceId) continue;
        manifests.push(payload);
      } else if (row.cache_kind === 'daily_pulse_resume_count' && !resumePayload) {
        resumePayload = payload;
      }
    }
    base.manifest_count = manifests.length;
    if (manifests.length > 0) {
      base.latest_transient_deferred = toNonNegInt(manifests[0]?.transient_deferred_count);
      base.soft_wall_clock_hit = Boolean(manifests[0]?.soft_wall_clock_hit === true);
      base.total_transient_deferred = manifests.reduce((sum, m) => sum + toNonNegInt(m?.transient_deferred_count), 0);
      base.latest_stamped_stubs = toNonNegInt(manifests[0]?.stamped_stub_count);
      base.total_stamped_stubs = manifests.reduce((sum, m) => sum + toNonNegInt(m?.stamped_stub_count), 0);
      base.latest_same_day_attempt_skipped = toNonNegInt(manifests[0]?.same_day_attempt_skipped_count);
      base.total_same_day_attempt_skipped = manifests.reduce((sum, m) => sum + toNonNegInt(m?.same_day_attempt_skipped_count), 0);
    }
    if (terminalEnvRemainingDue !== null) {
      base.remaining_due = terminalEnvRemainingDue;
    } else if (resumePayload) {
      const byScope = (resumePayload.last_remaining_by_scope && typeof resumePayload.last_remaining_by_scope === 'object')
        ? resumePayload.last_remaining_by_scope : {};
      if (workspaceId !== null) {
        const prefix = `w${workspaceId}:`;
        const scopedVals = Object.entries(byScope).filter(([k]) => k.startsWith(prefix)).map(([, v]) => toNonNegInt(v));
        const fallbackTop = String(resumePayload.scope_key || '').startsWith(prefix)
          ? Math.max(toNonNegInt(resumePayload.remaining_due), toNonNegInt(resumePayload.last_remaining_due)) : 0;
        base.remaining_due = Math.max(fallbackTop, ...scopedVals, 0);
      } else {
        const allScopeVals = Object.values(byScope).map((v) => toNonNegInt(v));
        base.remaining_due = Math.max(toNonNegInt(resumePayload.remaining_due), toNonNegInt(resumePayload.last_remaining_due), ...allScopeVals, 0);
      }
    }
    const terminalManifestHasOwnDeferrals = manifests.length >= expectedPassCount && base.latest_transient_deferred > 0;
    const effectiveLatestDeferred = (terminalResumePassConfirmedZero && !terminalManifestHasOwnDeferrals)
      ? 0
      : base.latest_transient_deferred;
    const envExplicit = toNonNegInt(env?.STAGE1_PIDGETS_DEFERRED);
    base.pidgets_deferred = Math.max(effectiveLatestDeferred, base.remaining_due, envExplicit);
    base.recovered_transient_deferred = (
      base.pidgets_deferred === 0 && !base.terminal_needs_resume && base.total_transient_deferred > 0
    ) ? base.total_transient_deferred : 0;
    return base;
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    warnings.push(`phase1b_telemetry: ${redactSecrets(err?.message || String(err)).slice(0, 180)}`);
    return base;
  }
}

export async function collectCookiePoolTelemetry(sql, { utcDate, workspaceId, warnings }) {
  const base = {
    total_cookies: 0, enabled_cookies: 0, healthy_count: 0,
    cooldown_count: 0, expired_count: 0, total_daily_requests: 0, max_cookie_daily_requests: 0
  };
  if (typeof sql !== 'function') return base;
  try {
    const rows = await sql`
      SELECT
        COUNT(*)::int AS total_cookies,
        COUNT(*) FILTER (WHERE is_enabled = TRUE)::int AS enabled_cookies,
        COUNT(*) FILTER (
          WHERE is_enabled = TRUE
            AND cookie_health IN ('valid', 'untested')
            AND (auth_cooldown_until IS NULL OR auth_cooldown_until <= NOW())
        )::int AS healthy_count,
        COUNT(*) FILTER (
          WHERE is_enabled = TRUE AND auth_cooldown_until IS NOT NULL AND auth_cooldown_until > NOW()
        )::int AS cooldown_count,
        COUNT(*) FILTER (WHERE cookie_health IN ('expired', 'decrypt_failed'))::int AS expired_count,
        COALESCE(SUM(CASE WHEN auth_daily_date = ${utcDate}::date THEN GREATEST(0, COALESCE(auth_daily_requests, 0)) ELSE 0 END), 0)::bigint AS total_daily_requests,
        COALESCE(MAX(CASE WHEN auth_daily_date = ${utcDate}::date THEN GREATEST(0, COALESCE(auth_daily_requests, 0)) ELSE 0 END), 0)::int AS max_cookie_daily_requests
      FROM public.workspace_cookie_pool
      WHERE (${workspaceId}::int IS NULL OR workspace_id = ${workspaceId}::int);
    `;
    const row = Array.isArray(rows) ? rows[0] : null;
    if (!row) return base;
    return {
      total_cookies: toNonNegInt(row.total_cookies),
      enabled_cookies: toNonNegInt(row.enabled_cookies),
      healthy_count: toNonNegInt(row.healthy_count),
      cooldown_count: toNonNegInt(row.cooldown_count),
      expired_count: toNonNegInt(row.expired_count),
      total_daily_requests: toSafeBigIntNumber(row.total_daily_requests),
      max_cookie_daily_requests: toNonNegInt(row.max_cookie_daily_requests)
    };
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    warnings.push(`cookie_pool_telemetry: ${redactSecrets(err?.message || String(err)).slice(0, 180)}`);
    return base;
  }
}

export async function collectPhase1AAuthTelemetry(sql, { utcDate, workspaceId, warnings }) {
  const base = {
    cookie_enabled_workspaces: 0, enabled_cookies: 0, crawled_keywords_today: 0,
    clean_auth_keywords_today: 0, soft_blocked_today: 0, partial_today: 0,
    missing_auth_today: 0, degraded_keywords_today: 0, degraded_ratio: 0, workspaces: []
  };
  if (typeof sql !== 'function') return base;
  try {
    const rows = await sql`
      WITH cookie_enabled_ws AS (
        SELECT
          w.id AS workspace_id,
          COUNT(wcp.id) FILTER (WHERE wcp.is_enabled = TRUE)::int AS enabled_cookies
        FROM public.workspaces w
        INNER JOIN public.workspace_cookie_pool wcp ON wcp.workspace_id = w.id
        WHERE (${workspaceId}::int IS NULL OR w.id = ${workspaceId}::int)
        GROUP BY w.id
        HAVING COUNT(wcp.id) FILTER (WHERE wcp.is_enabled = TRUE) > 0
      ),
      today_kw AS (
        SELECT
          cew.workspace_id, cew.enabled_cookies, wk.keyword_id, wk.last_crawl_status,
          ((wk.last_auth_crawled_at AT TIME ZONE 'UTC')::date = ${utcDate}::date) AS auth_crawled_today
        FROM cookie_enabled_ws cew
        LEFT JOIN public.workspace_keywords wk
          ON wk.workspace_id = cew.workspace_id
         AND wk.is_active = TRUE
         AND (
           (wk.last_crawled_at AT TIME ZONE 'UTC')::date = ${utcDate}::date
           OR (wk.last_auth_crawled_at AT TIME ZONE 'UTC')::date = ${utcDate}::date
           OR (wk.last_guest_crawled_at AT TIME ZONE 'UTC')::date = ${utcDate}::date
           OR (wk.last_crawl_status IN ('soft_blocked', 'partial', 'failed') AND (wk.updated_at AT TIME ZONE 'UTC')::date = ${utcDate}::date)
         )
      )
      SELECT
        workspace_id,
        MAX(enabled_cookies)::int AS enabled_cookies,
        COUNT(keyword_id)::int AS crawled_keywords_today,
        COUNT(keyword_id) FILTER (WHERE auth_crawled_today = TRUE AND last_crawl_status = 'ok')::int AS clean_auth_keywords_today,
        COUNT(keyword_id) FILTER (WHERE last_crawl_status = 'soft_blocked')::int AS soft_blocked_today,
        COUNT(keyword_id) FILTER (WHERE last_crawl_status = 'partial')::int AS partial_today,
        COUNT(keyword_id) FILTER (WHERE auth_crawled_today IS NOT TRUE)::int AS missing_auth_today,
        COUNT(keyword_id) FILTER (
          WHERE last_crawl_status IN ('soft_blocked', 'partial', 'failed') OR auth_crawled_today IS NOT TRUE
        )::int AS degraded_keywords_today
      FROM today_kw
      GROUP BY workspace_id
      ORDER BY workspace_id ASC;
    `;
    for (const r of Array.isArray(rows) ? rows : []) {
      const wid = Number(r?.workspace_id);
      const enabledCookies = toNonNegInt(r?.enabled_cookies);
      if (!Number.isInteger(wid) || wid <= 0 || enabledCookies <= 0) continue;
      const crawled = toNonNegInt(r?.crawled_keywords_today);
      const cleanAuth = Math.min(crawled, toNonNegInt(r?.clean_auth_keywords_today));
      const softBlocked = Math.min(crawled, toNonNegInt(r?.soft_blocked_today));
      const partial = Math.min(crawled, toNonNegInt(r?.partial_today));
      const missingAuth = Math.min(crawled, toNonNegInt(r?.missing_auth_today));
      const rawDegraded = r?.degraded_keywords_today !== undefined && r?.degraded_keywords_today !== null
        ? toNonNegInt(r.degraded_keywords_today)
        : Math.max(crawled - cleanAuth, softBlocked, partial, missingAuth);
      const degraded = Math.min(crawled, Math.max(rawDegraded, softBlocked, partial, missingAuth));
      const ratio = crawled > 0 ? roundTo(degraded / crawled, 4) : 0;
      base.cookie_enabled_workspaces += 1;
      base.enabled_cookies += enabledCookies;
      base.crawled_keywords_today += crawled;
      base.clean_auth_keywords_today += cleanAuth;
      base.soft_blocked_today += softBlocked;
      base.partial_today += partial;
      base.missing_auth_today += missingAuth;
      base.degraded_keywords_today += degraded;
      base.workspaces.push({
        workspace_id: wid, enabled_cookies: enabledCookies, crawled_keywords_today: crawled,
        clean_auth_keywords_today: cleanAuth, soft_blocked_today: softBlocked, partial_today: partial,
        missing_auth_today: missingAuth, degraded_keywords_today: degraded, degraded_ratio: ratio
      });
    }
    base.degraded_ratio = base.crawled_keywords_today > 0 ? roundTo(base.degraded_keywords_today / base.crawled_keywords_today, 4) : 0;
    return base;
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    warnings.push(`phase1a_auth_telemetry: ${redactSecrets(err?.message || String(err)).slice(0, 180)}`);
    return base;
  }
}

export async function collectDatabaseGrowthTelemetry(sql, { utcDate, githubRunId, warnings }) {
  const base = {
    db_size_bytes: 0, previous_utc_date: null, previous_db_size_bytes: null,
    db_size_delta_bytes: null, db_size_delta_pct: null, top_tables: []
  };
  if (typeof sql !== 'function') return base;
  try {
    const [sizeRows, tableRows, prevDigest] = await Promise.all([
      sql`SELECT pg_database_size(current_database())::bigint AS db_size_bytes;`,
      sql`
        SELECT c.relname::text AS table_name, pg_total_relation_size(c.oid)::bigint AS total_bytes,
               pg_relation_size(c.oid)::bigint AS table_bytes, pg_indexes_size(c.oid)::bigint AS index_bytes
        FROM pg_class c
        INNER JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
        ORDER BY pg_total_relation_size(c.oid) DESC, c.relname ASC
        LIMIT 10;
      `,
      readLatestPreviousOvernightDigest(sql, { beforeUtcDate: utcDate, excludeRunId: githubRunId })
    ]);
    base.db_size_bytes = toSafeBigIntNumber(sizeRows?.[0]?.db_size_bytes);
    const prevPayload = prevDigest?.payload && typeof prevDigest.payload === 'object' ? prevDigest.payload : null;
    const prevDbObj = prevPayload?.database && typeof prevPayload.database === 'object' ? prevPayload.database : prevPayload;
    const rawPrevSize = prevDbObj?.db_size_bytes;
    const prevTableMap = new Map();
    for (const pt of Array.isArray(prevDbObj?.top_tables) ? prevDbObj.top_tables : []) {
      if (pt && typeof pt.table_name === 'string' && Number.isFinite(Number(pt.total_bytes))) {
        prevTableMap.set(pt.table_name, Math.trunc(Number(pt.total_bytes)));
      }
    }
    if (prevDigest && rawPrevSize !== undefined && rawPrevSize !== null && Number.isFinite(Number(rawPrevSize))) {
      const prevBytes = toSafeBigIntNumber(rawPrevSize);
      base.previous_utc_date = prevDigest.utc_date || null;
      base.previous_db_size_bytes = prevBytes;
      base.db_size_delta_bytes = base.db_size_bytes - prevBytes;
      base.db_size_delta_pct = prevBytes > 0 ? roundTo((base.db_size_delta_bytes / prevBytes) * 100, 2) : null;
    }
    base.top_tables = (Array.isArray(tableRows) ? tableRows : []).map((r) => {
      const tableName = String(r?.table_name || '').trim().slice(0, 128);
      const totalBytes = toSafeBigIntNumber(r?.total_bytes);
      const prevTotal = prevTableMap.has(tableName) ? prevTableMap.get(tableName) : null;
      return {
        table_name: tableName, total_bytes: totalBytes,
        table_bytes: toSafeBigIntNumber(r?.table_bytes), index_bytes: toSafeBigIntNumber(r?.index_bytes),
        delta_bytes: prevTotal !== null ? (totalBytes - prevTotal) : null
      };
    });
    return base;
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    warnings.push(`database_growth_telemetry: ${redactSecrets(err?.message || String(err)).slice(0, 180)}`);
    return base;
  }
}

export async function collectPhase1BStampedStubTelemetry(sql, { utcDate, workspaceId, warnings }) {
  const base = { stamped_stubs_today: 0 };
  if (typeof sql !== 'function') return base;
  try {
    const livePinSql = liveMasterPinPredicateSql(sql, 'ump');
    const wsFilterSql = workspaceId !== null
      ? sql`AND (
          EXISTS (SELECT 1 FROM public.keyword_serp_positions ksp WHERE ksp.workspace_id = ${workspaceId}::int AND ksp.pin_id = ump.pin_id)
          OR EXISTS (SELECT 1 FROM public.campaign_tracked_pins ctp WHERE ctp.workspace_id = ${workspaceId}::int AND ctp.pin_id = ump.pin_id)
          OR EXISTS (SELECT 1 FROM public.workspace_watchlist ww WHERE ww.workspace_id = ${workspaceId}::int AND ww.entity_type = 'pin' AND ww.entity_key = ump.pin_id)
          OR EXISTS (SELECT 1 FROM public.workspace_newborn_pins wnp WHERE wnp.workspace_id = ${workspaceId}::int AND wnp.pin_id = ump.pin_id)
          OR EXISTS (SELECT 1 FROM public.workspace_creator_tracked_pins wctp WHERE wctp.workspace_id = ${workspaceId}::int AND wctp.pin_id = ump.pin_id)
          OR EXISTS (
            SELECT 1 FROM public.competitor_board_pins cbp
            INNER JOIN public.competitor_profiles cp ON cp.id = cbp.competitor_id
            INNER JOIN public.workspace_watchlist ww ON ww.workspace_id = ${workspaceId}::int AND ww.entity_type = 'creator' AND ww.entity_key = cp.username
            WHERE cbp.pin_id = ump.pin_id
          )
        )`
      : sql``;
    const rows = await sql`
      SELECT COUNT(*)::int AS stamped_stubs_today
      FROM public.universal_master_pins ump
      WHERE ${livePinSql}
        AND (ump.save_count IS NULL OR ump.is_hydrated = FALSE)
        AND COALESCE(ump.metadata->>'hydration_attempted_utc', '') >= ${utcDate}
        ${wsFilterSql};
    `;
    return { stamped_stubs_today: toNonNegInt(rows?.[0]?.stamped_stubs_today) };
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    warnings.push(`phase1b_stamped_stub_telemetry: ${redactSecrets(err?.message || String(err)).slice(0, 180)}`);
    return base;
  }
}
