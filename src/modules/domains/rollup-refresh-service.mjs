/**
 * src/modules/domains/rollup-refresh-service.mjs
 *
 * Workspace-isolated `domain_intelligence_rollup (workspace_id, domain)` materialization
 * extracted from `rollup-leaderboard-service.mjs` (`< 230 LOC`, 0 SCCs).
 *
 * Zero-DDL Velocity Sentinel Invariant:
 * - Unmeasured Day-1 domains (zero discovered pins with measured post-anchor velocity)
 *   materialize as `-1` (`UNMEASURED_DOMAIN_VELOCITY_SENTINEL`) in `daily_saves_velocity`
 *   and `avg_velocity` (NOT NULL columns); `0` is stored ONLY when >=1 pin has measured
 *   post-anchor velocity summing to `0`.
 */

import { isFatalPgSqlError } from '../../db/retry.mjs';
import { redactSecrets } from '../../http/security-and-response.mjs';
import { parseStrictPositiveInt as parseOptionalWorkspaceId } from '../../lib/validators.mjs';
import { PINTEREST_INTERNAL_DOMAIN_SQL_REGEX } from '../../domain/pin-intelligence-domain.mjs';
import { sqlFrag, execComposedSql } from '../../lib/sql-fragments.mjs';
import { buildDomainAggregationCtes } from './rollup-sql-builders.mjs';
import {
  WS_DOMAIN_OWNERS_CACHE_KIND,
  WS_DOMAIN_OWNERS_COUNTRY,
  buildRollupOwnerSignalsCtesFrag,
  persistWorkspaceDomainOwnersTx
} from './domain-official-owners-cache.mjs';

const inflightByScope = new Map();
const DEFAULT_LOCK_WAIT_MS = 30_000;

async function refreshSingleWorkspaceRollup(sql, wid, referenceTime, {
  lockWaitMs = DEFAULT_LOCK_WAIT_MS,
  lockRetries = 0,
  lockRetryDelayMs = 250
} = {}) {
  const aggCtes = buildDomainAggregationCtes({
    workspaceId: wid,
    referenceTime,
    forRollupRefresh: true
  });

  const ownerSignalsCtes = buildRollupOwnerSignalsCtesFrag({ sourceCteName: 'enriched' });
  const upsertTail = sqlFrag`
    , ${ownerSignalsCtes},
    upserted AS (
      INSERT INTO domain_intelligence_rollup (
        workspace_id, domain, total_pins, catalog_only_pins, unique_urls, pins_per_url,
        active_serp_pins, top3_pins, top10_pins, rank_11_50_pins, displaced_pins,
        best_rank, avg_rank, visibility_score, total_saves, avg_saves, total_repins,
        daily_saves_velocity, avg_velocity, accounts_count, sample_accounts,
        decay_rate_pct, refreshed_at
      )
      SELECT
        ${wid}::int, e.domain, e.total_pins, e.catalog_only_pins, e.unique_urls, e.pins_per_url,
        e.active_serp_pins, e.top3_pins, e.top10_pins, e.rank_11_50_pins, e.displaced_pins,
        e.best_rank, e.avg_rank, e.visibility_score, e.total_saves, e.avg_saves, e.total_repins,
        COALESCE(e.daily_saves_velocity, -1::numeric), COALESCE(e.avg_velocity, -1::numeric),
        e.accounts_count, to_jsonb(COALESCE(e.sample_accounts, ARRAY[]::text[])),
        e.decay_rate_pct, NOW()
      FROM enriched e
      WHERE e.is_linkless = FALSE AND e.domain IS NOT NULL
      ORDER BY e.domain ASC
      ON CONFLICT (workspace_id, domain) DO UPDATE SET
        total_pins = EXCLUDED.total_pins,
        catalog_only_pins = EXCLUDED.catalog_only_pins,
        unique_urls = EXCLUDED.unique_urls,
        pins_per_url = EXCLUDED.pins_per_url,
        active_serp_pins = EXCLUDED.active_serp_pins,
        top3_pins = EXCLUDED.top3_pins,
        top10_pins = EXCLUDED.top10_pins,
        rank_11_50_pins = EXCLUDED.rank_11_50_pins,
        displaced_pins = EXCLUDED.displaced_pins,
        best_rank = EXCLUDED.best_rank,
        avg_rank = EXCLUDED.avg_rank,
        visibility_score = EXCLUDED.visibility_score,
        total_saves = EXCLUDED.total_saves,
        avg_saves = EXCLUDED.avg_saves,
        total_repins = EXCLUDED.total_repins,
        daily_saves_velocity = EXCLUDED.daily_saves_velocity,
        avg_velocity = EXCLUDED.avg_velocity,
        accounts_count = EXCLUDED.accounts_count,
        sample_accounts = EXCLUDED.sample_accounts,
        decay_rate_pct = EXCLUDED.decay_rate_pct,
        refreshed_at = NOW()
      WHERE
        domain_intelligence_rollup.total_pins IS DISTINCT FROM EXCLUDED.total_pins OR
        domain_intelligence_rollup.catalog_only_pins IS DISTINCT FROM EXCLUDED.catalog_only_pins OR
        domain_intelligence_rollup.unique_urls IS DISTINCT FROM EXCLUDED.unique_urls OR
        domain_intelligence_rollup.pins_per_url IS DISTINCT FROM EXCLUDED.pins_per_url OR
        domain_intelligence_rollup.active_serp_pins IS DISTINCT FROM EXCLUDED.active_serp_pins OR
        domain_intelligence_rollup.top3_pins IS DISTINCT FROM EXCLUDED.top3_pins OR
        domain_intelligence_rollup.top10_pins IS DISTINCT FROM EXCLUDED.top10_pins OR
        domain_intelligence_rollup.rank_11_50_pins IS DISTINCT FROM EXCLUDED.rank_11_50_pins OR
        domain_intelligence_rollup.displaced_pins IS DISTINCT FROM EXCLUDED.displaced_pins OR
        domain_intelligence_rollup.best_rank IS DISTINCT FROM EXCLUDED.best_rank OR
        domain_intelligence_rollup.avg_rank IS DISTINCT FROM EXCLUDED.avg_rank OR
        domain_intelligence_rollup.visibility_score IS DISTINCT FROM EXCLUDED.visibility_score OR
        domain_intelligence_rollup.total_saves IS DISTINCT FROM EXCLUDED.total_saves OR
        domain_intelligence_rollup.avg_saves IS DISTINCT FROM EXCLUDED.avg_saves OR
        domain_intelligence_rollup.total_repins IS DISTINCT FROM EXCLUDED.total_repins OR
        domain_intelligence_rollup.daily_saves_velocity IS DISTINCT FROM EXCLUDED.daily_saves_velocity OR
        domain_intelligence_rollup.avg_velocity IS DISTINCT FROM EXCLUDED.avg_velocity OR
        domain_intelligence_rollup.accounts_count IS DISTINCT FROM EXCLUDED.accounts_count OR
        domain_intelligence_rollup.sample_accounts IS DISTINCT FROM EXCLUDED.sample_accounts OR
        domain_intelligence_rollup.decay_rate_pct IS DISTINCT FROM EXCLUDED.decay_rate_pct OR
        domain_intelligence_rollup.refreshed_at IS NULL OR
        domain_intelligence_rollup.refreshed_at < NOW() - INTERVAL '55 minutes'
      RETURNING domain
    ),
    linkless_upserted AS (
      INSERT INTO workspace_linkless_rollup (
        workspace_id, total_pins, active_serp_pins, displaced_pins,
        total_saves, total_repins, daily_saves_velocity, avg_velocity,
        top10_slots, unique_keywords, unique_boards, refreshed_at
      )
      SELECT
        ${wid}::int, e.total_pins, e.active_serp_pins, e.displaced_pins,
        e.total_saves, e.total_repins,
        COALESCE(e.daily_saves_velocity, -1::double precision),
        COALESCE(e.avg_velocity, -1::double precision),
        e.top10_pins, COALESCE(e.unique_keywords, 0), COALESCE(e.unique_boards, 0), NOW()
      FROM enriched e
      WHERE e.is_linkless = TRUE
      ON CONFLICT (workspace_id) DO UPDATE SET
        total_pins = EXCLUDED.total_pins,
        active_serp_pins = EXCLUDED.active_serp_pins,
        displaced_pins = EXCLUDED.displaced_pins,
        total_saves = EXCLUDED.total_saves,
        total_repins = EXCLUDED.total_repins,
        daily_saves_velocity = EXCLUDED.daily_saves_velocity,
        avg_velocity = EXCLUDED.avg_velocity,
        top10_slots = EXCLUDED.top10_slots,
        unique_keywords = EXCLUDED.unique_keywords,
        unique_boards = EXCLUDED.unique_boards,
        refreshed_at = NOW()
      WHERE
        workspace_linkless_rollup.total_pins IS DISTINCT FROM EXCLUDED.total_pins OR
        workspace_linkless_rollup.active_serp_pins IS DISTINCT FROM EXCLUDED.active_serp_pins OR
        workspace_linkless_rollup.displaced_pins IS DISTINCT FROM EXCLUDED.displaced_pins OR
        workspace_linkless_rollup.total_saves IS DISTINCT FROM EXCLUDED.total_saves OR
        workspace_linkless_rollup.total_repins IS DISTINCT FROM EXCLUDED.total_repins OR
        workspace_linkless_rollup.daily_saves_velocity IS DISTINCT FROM EXCLUDED.daily_saves_velocity OR
        workspace_linkless_rollup.avg_velocity IS DISTINCT FROM EXCLUDED.avg_velocity OR
        workspace_linkless_rollup.top10_slots IS DISTINCT FROM EXCLUDED.top10_slots OR
        workspace_linkless_rollup.unique_keywords IS DISTINCT FROM EXCLUDED.unique_keywords OR
        workspace_linkless_rollup.unique_boards IS DISTINCT FROM EXCLUDED.unique_boards OR
        workspace_linkless_rollup.refreshed_at IS NULL OR
        workspace_linkless_rollup.refreshed_at < NOW() - INTERVAL '55 minutes'
      RETURNING workspace_id
    ),
    linkless_pruned AS (
      DELETE FROM workspace_linkless_rollup wlr
      WHERE wlr.workspace_id = ${wid}
        AND NOT EXISTS (SELECT 1 FROM enriched e WHERE e.is_linkless = TRUE)
      RETURNING wlr.workspace_id
    ),
    pruned AS (
      DELETE FROM domain_intelligence_rollup dir
      WHERE dir.workspace_id = ${wid}
        AND (
          (POSITION('pin' IN dir.domain) > 0 AND dir.domain ~* ${PINTEREST_INTERNAL_DOMAIN_SQL_REGEX})
          OR (
            NOT EXISTS (SELECT 1 FROM upserted u WHERE u.domain = dir.domain)
            AND NOT EXISTS (SELECT 1 FROM enriched e WHERE e.is_linkless = FALSE AND e.domain = dir.domain)
          )
        )
      RETURNING dir.domain
    ),
    pruned_owners AS (
      DELETE FROM trends_cache tc
      WHERE tc.cache_kind = ${WS_DOMAIN_OWNERS_CACHE_KIND}
        AND tc.country = ${WS_DOMAIN_OWNERS_COUNTRY}
        AND tc.filter_key = ${String(wid)}
        AND NOT EXISTS (SELECT 1 FROM enriched e WHERE e.is_linkless = FALSE AND e.domain IS NOT NULL)
    )
    SELECT
      e.domain,
      COALESCE(po.pin_official_users, '[]'::jsonb) AS pin_official_users,
      COALESCE(pv.profile_verified_owners, '[]'::jsonb) AS profile_verified_owners
    FROM enriched e
    LEFT JOIN pin_official_agg po ON po.domain = e.domain
    LEFT JOIN profile_verified_agg pv ON pv.domain = e.domain
    WHERE e.is_linkless = FALSE AND e.domain IS NOT NULL;
  `;

  const runScoped = async (timeoutMs, fn) => {
    if (typeof sql.begin === 'function') {
      const effectiveWaitMs = Math.max(0, Math.min(120_000, Math.floor(Number(lockWaitMs ?? DEFAULT_LOCK_WAIT_MS) || 0)));
      const maxAttempts = Math.max(1, 1 + Math.max(0, Math.floor(Number(lockRetries) || 0)));
      const baseDelayMs = Math.max(0, Math.floor(Number(lockRetryDelayMs) || 0));
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        const fastOutcome = await sql.begin(async (tx) => {
          const lockRows = await tx`
            SELECT set_config('statement_timeout', ${String(timeoutMs)}, true) AS timeout_set,
                   pg_try_advisory_xact_lock(706165900, ${wid}) AS lock_acquired;
          `;
          if (lockRows?.[0]?.lock_acquired === false) {
            return { count: 0, skipped: true, skip_reason: 'lock_contention', completed: false, lock_attempts: attempt };
          }
          return await fn(tx);
        });
        if (!fastOutcome?.skipped) return fastOutcome;

        if (effectiveWaitMs > 0) {
          try {
            const waitedOutcome = await sql.begin(async (tx) => {
              const waitStmtTimeoutMs = Math.max(timeoutMs, effectiveWaitMs + 5_000);
              await tx`
                SELECT set_config('statement_timeout', ${String(waitStmtTimeoutMs)}, true) AS timeout_set,
                       set_config('lock_timeout', ${String(effectiveWaitMs)}, true) AS lock_timeout_set;
              `;
              const waitRows = await tx`
                SELECT pg_advisory_xact_lock(706165900, ${wid}) AS lock_wait,
                       TRUE AS lock_acquired;
              `;
              if (waitRows?.[0]?.lock_acquired !== true) {
                return { count: 0, skipped: true, skip_reason: 'lock_contention', completed: false, lock_attempts: attempt, lock_waited_ms: effectiveWaitMs };
              }
              await tx`
                SELECT set_config('statement_timeout', ${String(timeoutMs)}, true) AS timeout_set,
                       set_config('lock_timeout', '0', true) AS lock_timeout_set;
              `;
              return await fn(tx);
            });
            if (!waitedOutcome?.skipped) return waitedOutcome;
          } catch (waitErr) {
            if (isFatalPgSqlError(waitErr) || String(waitErr?.code || '') !== '55P03') throw waitErr;
          }
        }
        if (attempt < maxAttempts) {
          if (baseDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, baseDelayMs * attempt));
          continue;
        }
        console.warn(`[refreshDomainIntelligenceRollup] Advisory lock contention for ws=${wid} after waiting ${effectiveWaitMs}ms (${attempt} attempt(s)); skipping refresh.`);
        return { count: 0, skipped: true, skip_reason: 'lock_contention', completed: false, lock_attempts: attempt, lock_waited_ms: effectiveWaitMs };
      }
    }
    return await fn(sql);
  };

  return await runScoped(120000, async (execSql) => {
    const liveRows = await execComposedSql(execSql, ['', ' ', ''], aggCtes, upsertTail);
    const validRows = Array.isArray(liveRows)
      ? liveRows.filter((r) => String(r?.domain || '').trim() !== '')
      : [];
    if (validRows.length > 0) {
      await persistWorkspaceDomainOwnersTx(execSql, wid, validRows, { referenceTime });
    }
    return { count: validRows.length, skipped: false, completed: true };
  });
}

/**
 * Refreshes workspace-isolated `domain_intelligence_rollup (workspace_id, domain)`.
 * When `workspaceId` is provided, refreshes strictly that workspace; otherwise refreshes every workspace.
 */
export async function refreshDomainIntelligenceRollup(sql, {
  workspaceId = null,
  throwOnError = false,
  lockWaitMs = DEFAULT_LOCK_WAIT_MS,
  lockRetries = 0,
  lockRetryDelayMs = 250
} = {}) {
  const wid = parseOptionalWorkspaceId(workspaceId);
  const lockKey = wid !== null ? `ws:${wid}` : 'all';
  let sharedPromise = inflightByScope.get(lockKey);

  if (!sharedPromise) {
    const runRefresh = async () => {
      const referenceTime = new Date(Math.floor(Date.now() / 3600000) * 3600000).toISOString();
      let targetWorkspaceIds = [];
      if (wid !== null) {
        targetWorkspaceIds = [wid];
      } else {
        const wsRows = await sql`SELECT id FROM workspaces ORDER BY id ASC;`;
        targetWorkspaceIds = Array.isArray(wsRows)
          ? wsRows.map((r) => Number(r.id)).filter((n) => Number.isInteger(n) && n > 0)
          : [];
        if (targetWorkspaceIds.length === 0) targetWorkspaceIds = [1];
      }

      let totalCount = 0;
      let skippedCount = 0;
      const perWorkspace = {};
      for (const targetWid of targetWorkspaceIds) {
        const res = await refreshSingleWorkspaceRollup(sql, targetWid, referenceTime, { lockWaitMs, lockRetries, lockRetryDelayMs });
        perWorkspace[targetWid] = res.count;
        totalCount += res.count;
        if (res.skipped) skippedCount += 1;
      }

      const allSkipped = skippedCount > 0 && skippedCount === targetWorkspaceIds.length;
      return {
        success: true,
        completed: skippedCount === 0,
        count: totalCount,
        workspaces_refreshed: targetWorkspaceIds.length - skippedCount,
        ...(skippedCount > 0
          ? {
              skipped: true,
              skip_reason: 'lock_contention',
              workspaces_skipped: skippedCount,
              all_skipped: allSkipped
            }
          : {}),
        per_workspace: perWorkspace
      };
    };

    sharedPromise = runRefresh()
      .then((value) => ({ ok: true, value }))
      .catch((err) => {
        const safeMsg = redactSecrets(err?.message || 'Rollup refresh failed');
        console.warn('[refreshDomainIntelligenceRollup] Error refreshing rollup:', safeMsg);
        return { ok: false, err, safeMsg };
      })
      .finally(() => {
        inflightByScope.delete(lockKey);
      });
    inflightByScope.set(lockKey, sharedPromise);
  }

  const outcome = await sharedPromise;
  if (outcome.ok) return outcome.value;
  if (throwOnError || isFatalPgSqlError(outcome.err)) throw outcome.err;
  return { success: false, error: outcome.safeMsg };
}
