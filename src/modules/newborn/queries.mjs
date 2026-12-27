/**
 * src/modules/newborn/queries.mjs
 *
 * Read/Query & Staging Management Facade for `/newborn` Studio (`< 500 LOC`).
 * Migrated 100% onto `workspace_newborn_pins JOIN universal_master_pins` (zero rookie subsystem).
 */

import { isFatalPgSqlError } from '../../db/retry.mjs';
import { liveMasterPinPredicateSql } from '../../lib/live-pin-sql.mjs';
import { enforceArrayWireBudget, WIRE_BUDGET_BYTES } from '../../lib/wire-budget.mjs';
import { redactSecrets } from '../../http/security-and-response.mjs';
import {
  SURFACES_CATALOG,
  OFFICIAL_L1_INTERESTS,
  getNewbornCookieStatus
} from './settings.mjs';
import { computeNextNewbornRehuntAt } from './settings-schedule.mjs';
import { buildNewbornCrossoverMatrix } from './intelligence.mjs';
import {
  assertFolderInWorkspace,
  getWorkspaceSettingsBundle
} from '../workspaces/context.mjs';
import { parseStrictPositiveInt } from '../workspaces/entity-lifecycle.mjs';
import { buildNewbornNotDismissedPinSql } from '../workspaces/campaign-dismissals-sql.mjs';
import { projectWireNewbornRun } from './run-queue-wire.mjs';
import {
  sanitizeNewbornRunRow,
  assertRunInWorkspace,
  listNewbornRuns,
  deleteNewbornRun,
  deleteNewbornRunsBulk,
  clearFailedAndEmptyNewbornRuns
} from './queries-runs.mjs';

export {
  sanitizeNewbornRunRow,
  assertRunInWorkspace,
  listNewbornRuns,
  deleteNewbornRun,
  deleteNewbornRunsBulk,
  clearFailedAndEmptyNewbornRuns
};

export {
  listNewbornCandidates,
  updateNewbornCandidateStage
} from './queries-candidates.mjs';

/**
 * Single-pass Executive Overview for `/api/newborn/overview`.
 */
export async function getNewbornOverview(sql, env = {}, { workspaceId = 1, folderId = null, includeHighlights = false, skipOwnershipCheck = false, includeCookieEnc = true } = {}) {
  const wid = parseStrictPositiveInt(workspaceId) || 1;
  const fid = parseStrictPositiveInt(folderId);
  if (fid !== null && !skipOwnershipCheck) await assertFolderInWorkspace(sql, fid, wid);

  const fetchRecentRuns = () => sql`
    SELECT id, run_type, status, execution_mode, progress_stage, progress_detail, progress_pct, error_message,
           workspace_id, folder_id, cluster_id, seed_queries, surfaces_used, cookie_mode,
           candidates_discovered, candidates_qualified,
           golden_pins_count, auto_watchlisted_count, auto_promoted_count,
           snowball_hops_executed, shards_total, shards_completed, shards_failed,
           github_run_id, github_run_url, cancel_requested_at,
           telemetry, started_at, completed_at,
           GREATEST(
             CASE WHEN jsonb_typeof(seed_queries) = 'array' THEN jsonb_array_length(seed_queries) ELSE 0 END,
             CASE WHEN jsonb_typeof(selected_keywords) = 'array' THEN jsonb_array_length(selected_keywords) ELSE 0 END
           )::int AS keywords_count
    FROM newborn_runs
    WHERE workspace_id = ${wid}
      AND (${fid}::int IS NULL OR folder_id = ${fid})
    ORDER BY started_at DESC
    LIMIT 12;
  `;

  const liveUmpSql = liveMasterPinPredicateSql(sql, 'ump');
  const notDismissedFolderSql = fid !== null
    ? buildNewbornNotDismissedPinSql(sql, { workspaceId: wid, folderId: fid, wnpAlias: 'wnp' })
    : sql`TRUE`;
  const notDismissedAnchorSql = fid !== null
    ? buildNewbornNotDismissedPinSql(sql, { workspaceId: wid, folderId: fid, wnpAlias: 'wnp_a' })
    : sql`TRUE`;
  const folderCondWnpSql = fid !== null ? sql`AND wnp.folder_id = ${fid} AND ${notDismissedFolderSql}` : sql``;
  const folderCondAnchorSql = fid !== null ? sql`AND wnp_a.folder_id = ${fid} AND ${notDismissedAnchorSql}` : sql``;
  const folderCondCtpSql = fid !== null ? sql`AND ctp.folder_id = ${fid}` : sql``;
  const watchlistUnionSql = fid !== null
    ? sql``
    : sql`UNION SELECT ww.entity_key AS pin_id FROM workspace_watchlist ww WHERE ww.workspace_id = ${wid} AND ww.entity_type = 'pin'`;

  const statsPromise = sql`
    SELECT
      COUNT(*)::int AS total_candidates,
      COUNT(*) FILTER (WHERE wnp.stage = 'discovered')::int AS discovered_count,
      COUNT(*) FILTER (WHERE wnp.stage = 'watchlist')::int AS watchlist_count,
      COUNT(*) FILTER (WHERE wnp.stage = 'promoted')::int AS promoted_count,
      COUNT(*) FILTER (WHERE wnp.stage = 'discarded')::int AS discarded_count,
      COUNT(*) FILTER (WHERE wnp.is_golden_pin = TRUE AND wnp.stage <> 'discarded')::int AS golden_pins_count,
      COUNT(*) FILTER (WHERE ump.is_linkless = TRUE AND wnp.stage <> 'discarded')::int AS linkless_vacuum_count,
      COUNT(*) FILTER (WHERE wnp.is_rookie_outlier = TRUE AND wnp.stage <> 'discarded')::int AS rookie_outliers_count,
      COUNT(*) FILTER (WHERE wnp.stage <> 'discarded' AND (wnp.first_surface = 'serp_dual_capture' OR wnp.discovered_surfaces ? 'serp_dual_capture'))::int AS daily_catch_count,
      COALESCE(ROUND(AVG(wnp.golden_score) FILTER (WHERE wnp.stage <> 'discarded')::numeric, 2), 0)::double precision AS avg_golden_score,
      (
        SELECT COUNT(*)::int FROM (
          SELECT wnp_a.pin_id FROM workspace_newborn_pins wnp_a
          WHERE wnp_a.workspace_id = ${wid} AND wnp_a.stage <> 'discarded' ${folderCondAnchorSql}
          UNION
          SELECT ctp.pin_id FROM campaign_tracked_pins ctp
          WHERE ctp.workspace_id = ${wid} ${folderCondCtpSql} AND ctp.source_type = 'newborn' AND ctp.is_active = TRUE
          ${watchlistUnionSql}
        ) active_tracked
      ) AS active_daily_anchors_count
    FROM workspace_newborn_pins wnp
    JOIN universal_master_pins ump ON ump.pin_id = wnp.pin_id
    WHERE wnp.workspace_id = ${wid}
      AND ${liveUmpSql} ${folderCondWnpSql};
  `;

  const nextSchedulePromise = sql`
    SELECT MIN(newborn_next_hunt_at) AS next_rehunt_at
    FROM keyword_folders
    WHERE workspace_id = ${wid}
      AND newborn_crawl_enabled = TRUE
      AND newborn_next_hunt_at IS NOT NULL
      AND (${fid}::int IS NULL OR id = ${fid});
  `;

  const topCandidatesPromise = includeHighlights
    ? sql`
        SELECT wnp.pin_id, ump.title, COALESCE(wnp.discovery_board_name, ump.board_name) AS board_name,
               wnp.is_golden_pin, ump.is_linkless, wnp.golden_score,
               ump.repin_count, ump.save_count, ump.daily_repin_velocity AS repin_per_day, ump.visual_annotations
        FROM workspace_newborn_pins wnp
        JOIN universal_master_pins ump ON ump.pin_id = wnp.pin_id
        WHERE wnp.workspace_id = ${wid}
          AND ${liveUmpSql}
          AND (${fid}::int IS NULL OR wnp.folder_id = ${fid})
          AND ${notDismissedFolderSql}
          AND wnp.stage IN ('discovered', 'watchlist', 'promoted')
        ORDER BY ump.repin_count DESC NULLS LAST, wnp.golden_score DESC, wnp.first_seen_at DESC
        LIMIT 100;
      `
    : Promise.resolve([]);

  const [bundle, statsRows, recentRuns, topCandidates, nextSchedRows] = await Promise.all([
    getWorkspaceSettingsBundle(sql, wid, { includeNewborn: false, includeCookieEnc, env }),
    statsPromise,
    includeHighlights ? fetchRecentRuns() : Promise.resolve([]),
    topCandidatesPromise,
    nextSchedulePromise.catch((err) => {
      if (isFatalPgSqlError(err)) throw err;
      console.warn('[newborn/queries] nextSchedulePromise warning:', redactSecrets(err?.message || String(err)));
      return [];
    })
  ]);
  const wsSettings = bundle.wsSettings;
  const cookieStatus = await getNewbornCookieStatus(sql, env, {
    workspaceId: wid,
    resolvedCookie: bundle.resolvedCookie,
    wsSettings,
    cookiePoolSummary: bundle.cookiePoolSummary,
    metadataOnly: !includeCookieEnc
  });

  const counts = statsRows?.[0] || {};
  const defaultNextRehuntAt = computeNextNewbornRehuntAt({
    cadenceDays: wsSettings?.default_newborn_cadence_days ?? 10
  });
  const realNextRehuntAt = nextSchedRows?.[0]?.next_rehunt_at
    ? new Date(nextSchedRows[0].next_rehunt_at).toISOString()
    : null;
  const crossoverHighlights = includeHighlights ? buildNewbornCrossoverMatrix(topCandidates || [], { limit: 10 }) : [];

  const overviewPayload = {
    success: true,
    folder_id: fid,
    counts: {
      total_candidates: Number(counts.total_candidates || 0),
      discovered_count: Number(counts.discovered_count || 0),
      watchlist_count: Number(counts.watchlist_count || 0),
      promoted_count: Number(counts.promoted_count || 0),
      discarded_count: Number(counts.discarded_count || 0),
      golden_pins_count: Number(counts.golden_pins_count || 0),
      linkless_vacuum_count: Number(counts.linkless_vacuum_count || 0),
      rookie_outliers_count: Number(counts.rookie_outliers_count || 0),
      daily_catch_count: Number(counts.daily_catch_count || 0),
      avg_golden_score: Number(counts.avg_golden_score || 0),
      active_daily_anchors_count: Number(counts.active_daily_anchors_count || 0)
    },
    cookie_status: cookieStatus,
    automation_schedule: {
      next_rehunt_at: realNextRehuntAt,
      default_next_rehunt_at: defaultNextRehuntAt
    },
    pin_graph_rules: wsSettings?.pin_graph_rules || null,
    surfaces_catalog: SURFACES_CATALOG,
    l1_interests_catalog: OFFICIAL_L1_INTERESTS,
    crossover_highlights: crossoverHighlights,
    recent_runs: (recentRuns || []).map((row) => projectWireNewbornRun(row, { maxSeedPreview: 5, maxBytes: 4096 }))
  };

  return enforceArrayWireBudget(overviewPayload, {
    maxBytes: WIRE_BUDGET_BYTES - 1024,
    independentListPaths: ['crossover_highlights', 'recent_runs'],
    compactSteps: [
      (p, { truncateText }) => {
        if (Array.isArray(p?.recent_runs)) {
          p.recent_runs = p.recent_runs.map((r) => {
            if (!r || typeof r !== 'object') return r;
            const { telemetry: _t, ...slim } = projectWireNewbornRun(r, { maxSeedPreview: 0, maxBytes: 2048 });
            return slim;
          });
        }
        if (Array.isArray(p?.crossover_highlights)) {
          p.crossover_highlights = p.crossover_highlights.map((h) => (h && typeof h === 'object' ? {
            ...h,
            term: truncateText(h.term, 80),
            annotation: truncateText(h.annotation, 80),
            display: truncateText(h.display, 80),
            sample_boards: Array.isArray(h.sample_boards) ? h.sample_boards.slice(0, 3).map((b) => truncateText(b, 60)) : h.sample_boards,
            top_board_names: Array.isArray(h.top_board_names) ? h.top_board_names.slice(0, 3) : h.top_board_names,
            sample_pin_ids: Array.isArray(h.sample_pin_ids) ? h.sample_pin_ids.slice(0, 3) : h.sample_pin_ids
          } : h));
        }
      }
    ]
  });
}
