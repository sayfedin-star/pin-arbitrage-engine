/**
 * scripts/lib/keyword-fleet-consolidate-helpers.mjs
 *
 * Top-annotations aggregation and single-keyword / global-broadcast summary report helpers
 * extracted from `scripts/lib/keyword-fleet-consolidate.mjs`.
 */

import { winsorize } from '../../src/modules/keywords/service.mjs';
import { sanitizeVisualAnnotations } from '../../src/domain/pin-intelligence.mjs';
import { redactKeyword } from '../../src/lib/ci-redaction.mjs';
import {
  formatFleetStatusBadge,
  buildSingleKeywordConsolidateReport,
  buildGlobalBroadcastConsolidateReport
} from './keyword-fleet-reports.mjs';

function computeCoreVisualAnchors(serpPins) {
  const tagCounts = new Map();
  for (const p of serpPins) {
    const unique = new Set(sanitizeVisualAnnotations(p.visual_annotations, { maxItems: 15 }).map((s) => s.toLowerCase()));
    for (const t of unique) tagCounts.set(t, (tagCounts.get(t) || 0) + 1);
  }
  return Array.from(tagCounts.entries())
    .map(([tag, count]) => ({ tag, count, overlapPct: Math.round((count / (serpPins.length || 1)) * 100) }))
    .sort((a, b) => b.count - a.count)
    .filter((t) => t.count >= 3);
}

export async function consolidateSingleKeyword(sql, targetKeyword, env, workspaceId = null) {
  const [kw] = await sql`
    SELECT
      tk.id, tk.keyword, tk.category, tk.updated_at,
      COALESCE(
        (SELECT MAX(wk.last_crawled_at) FROM workspace_keywords wk WHERE wk.keyword_id = tk.id AND (${workspaceId}::int IS NULL OR wk.workspace_id = ${workspaceId})),
        tk.updated_at
      ) AS last_crawled_at
    FROM tracked_keywords tk
    WHERE LOWER(tk.keyword) = ${targetKeyword}
      AND (
        ${workspaceId}::int IS NULL
        OR EXISTS (SELECT 1 FROM workspace_keywords wk WHERE wk.keyword_id = tk.id AND wk.workspace_id = ${workspaceId})
        OR EXISTS (SELECT 1 FROM keyword_folder_items kfi JOIN keyword_folders kf ON kf.id = kfi.folder_id WHERE kfi.keyword_id = tk.id AND kf.workspace_id = ${workspaceId})
      )
    LIMIT 1;
  `;
  if (!kw) {
    console.warn(`[!] Keyword ${redactKeyword(targetKeyword, { env })} not found for consolidation.`);
    return { skipped: true, mdReport: '' };
  }

  const [velRow] = await sql`
    SELECT
      COUNT(*)::int as active_count,
      COALESCE(SUM(ump.save_count), 0)::bigint as total_active_saves,
      COALESCE(SUM(ump.repin_count), 0)::bigint as total_active_repins
    FROM keyword_serp_positions ksp
    JOIN universal_master_pins ump ON ump.pin_id = ksp.pin_id
    WHERE ksp.keyword_id = ${kw.id}
      AND (${workspaceId}::int IS NULL OR ksp.workspace_id = ${workspaceId})
      AND ksp.is_displaced = FALSE
      AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = ksp.workspace_id AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id);
  `;
  const pinVelRows = await sql`
    SELECT ump.daily_save_velocity
    FROM keyword_serp_positions ksp
    JOIN universal_master_pins ump ON ump.pin_id = ksp.pin_id
    WHERE ksp.keyword_id = ${kw.id}
      AND (${workspaceId}::int IS NULL OR ksp.workspace_id = ${workspaceId})
      AND ksp.is_displaced = FALSE
      AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = ksp.workspace_id AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id);
  `;
  const winsorizedVels = winsorize(
    pinVelRows.filter((r) => r.daily_save_velocity != null).map((r) => Number(r.daily_save_velocity)),
    0.95
  );
  const avgVelocity = winsorizedVels.length > 0
    ? Math.round(winsorizedVels.reduce((a, b) => a + b, 0) / winsorizedVels.length)
    : 0;
  const activeCount = Number(velRow?.active_count || 0);
  const totalActiveSaves = Number(velRow?.total_active_saves || 0);

  const serpHarvestEnabled = !['false', '0'].includes(String(env.ENABLE_SERP_HARVEST ?? 'true').trim().toLowerCase());
  if (serpHarvestEnabled && activeCount > 0) {
    if (workspaceId !== null) {
      await sql`
        UPDATE workspace_keywords
        SET updated_at = NOW()
        WHERE workspace_id = ${workspaceId} AND keyword_id = ${kw.id} AND last_crawl_status IN ('ok', 'partial');
      `;
    } else {
      await sql`
        UPDATE workspace_keywords
        SET updated_at = NOW()
        WHERE keyword_id = ${kw.id} AND last_crawl_status IN ('ok', 'partial');
      `;
    }
  }
  await sql`UPDATE tracked_keywords SET updated_at = NOW() WHERE id = ${kw.id};`;

  const [displacedStats] = await sql`
    SELECT COUNT(DISTINCT ksp.pin_id)::int as displaced_vault
    FROM keyword_serp_positions ksp
    WHERE ksp.keyword_id = ${kw.id}
      AND (${workspaceId}::int IS NULL OR ksp.workspace_id = ${workspaceId})
      AND ksp.is_displaced = TRUE
      AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = ksp.workspace_id AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id);
  `;

  const serpPins = await sql`
    SELECT ksp.pin_id, ump.title, ump.save_count, ump.repin_count, ump.daily_save_velocity, ump.image_url, COALESCE(ump.visual_annotations, '[]'::jsonb) AS visual_annotations
    FROM keyword_serp_positions ksp
    JOIN universal_master_pins ump ON ump.pin_id = ksp.pin_id
    WHERE ksp.keyword_id = ${kw.id}
      AND (${workspaceId}::int IS NULL OR ksp.workspace_id = ${workspaceId})
      AND ksp.is_displaced = FALSE
      AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = ksp.workspace_id AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id)
    ORDER BY ksp.rank_position ASC NULLS LAST, ksp.guest_rank_position ASC NULLS LAST;
  `;

  const coreAnchors = computeCoreVisualAnchors(serpPins);
  const topRising = serpPins
    .filter((p) => Number(p.daily_save_velocity) > 0)
    .sort((a, b) => Number(b.daily_save_velocity) - Number(a.daily_save_velocity))
    .slice(0, 5);
  const displacedVault = Number(displacedStats?.displaced_vault || 0);

  return {
    skipped: false,
    mdReport: buildSingleKeywordConsolidateReport({
      kw,
      fleetStatus: formatFleetStatusBadge(env),
      activeCount,
      displacedVault,
      totalCatalog: activeCount + displacedVault,
      avgVelocity,
      totalCatalogSaves: totalActiveSaves,
      deadPins: 0,
      coreAnchors,
      topRising
    })
  };
}

export async function consolidateGlobalBroadcast(sql, env, workspaceId = null, targetKeyword = '', intakeBatchId = '') {
  console.log(intakeBatchId ? `[*] Consolidating intake batch run (${intakeBatchId})...` : '[*] Consolidating multi-keyword broadcast run...');
  const isWildcard = !intakeBatchId && (!targetKeyword || ['all', 'cron', '*'].includes(targetKeyword));
  const commaTargets = isWildcard ? [] : Array.from(new Set(targetKeyword.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)));
  const hasTargets = commaTargets.length > 0;
  const hasBatch = Boolean(intakeBatchId);

  const keywords = await sql`
    SELECT
      tk.id, tk.keyword, tk.category,
      COALESCE(
        (SELECT MAX(COALESCE(kfi_t.serp_top_n, kf_t.serp_top_n))
         FROM keyword_folder_items kfi_t
         JOIN keyword_folders kf_t ON kf_t.id = kfi_t.folder_id
         WHERE kfi_t.keyword_id = tk.id AND (${workspaceId}::int IS NULL OR kf_t.workspace_id = ${workspaceId})),
        (SELECT MAX(ws.default_serp_top_n) FROM workspace_settings ws WHERE (${workspaceId}::int IS NULL OR ws.workspace_id = ${workspaceId})),
        25
      )::int AS target_pin_count,
      MAX(wk.last_crawled_at) AS last_crawled_at,
      COUNT(DISTINCT ksp.pin_id)::int AS total_inspected_pins
    FROM tracked_keywords tk
    LEFT JOIN workspace_keywords wk
      ON wk.keyword_id = tk.id
     AND (${workspaceId}::int IS NULL OR wk.workspace_id = ${workspaceId})
    LEFT JOIN keyword_serp_positions ksp
      ON ksp.keyword_id = tk.id
     AND (${workspaceId}::int IS NULL OR ksp.workspace_id = ${workspaceId})
     AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = ksp.workspace_id AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id)
    WHERE (
        ${hasBatch}::boolean = FALSE
        OR (
          wk.workspace_id = ${workspaceId}
          AND (
            wk.metadata->>'intake_batch_id' = ${intakeBatchId}
            OR (jsonb_typeof(wk.metadata->'intake_batches') = 'object' AND wk.metadata->'intake_batches' ? ${intakeBatchId})
          )
        )
      )
      AND (${hasTargets}::boolean = FALSE OR LOWER(tk.keyword) = ANY(${commaTargets}::text[]))
      AND (
        (${workspaceId}::int IS NULL AND (
          EXISTS (SELECT 1 FROM keyword_folder_items kfi_a WHERE kfi_a.keyword_id = tk.id AND kfi_a.is_active = TRUE)
          OR EXISTS (
            SELECT 1 FROM workspace_keywords wk_a
            WHERE wk_a.keyword_id = tk.id AND wk_a.is_active = TRUE
              AND NOT EXISTS (
                SELECT 1 FROM keyword_folder_items kfi_u
                WHERE kfi_u.workspace_id = wk_a.workspace_id AND kfi_u.keyword_id = wk_a.keyword_id
              )
          )
        ))
        OR (${workspaceId}::int IS NOT NULL AND (
          EXISTS (SELECT 1 FROM keyword_folder_items kfi_w WHERE kfi_w.keyword_id = tk.id AND kfi_w.workspace_id = ${workspaceId} AND kfi_w.is_active = TRUE)
          OR EXISTS (
            SELECT 1 FROM workspace_keywords wk_w
            WHERE wk_w.keyword_id = tk.id AND wk_w.workspace_id = ${workspaceId} AND wk_w.is_active = TRUE
              AND NOT EXISTS (
                SELECT 1 FROM keyword_folder_items kfi_uw
                WHERE kfi_uw.workspace_id = ${workspaceId} AND kfi_uw.keyword_id = tk.id
              )
          )
        ))
      )
    GROUP BY tk.id, tk.keyword, tk.category
    ORDER BY MAX(wk.last_crawled_at) DESC NULLS LAST, tk.id ASC;
  `;
  return {
    skipped: false,
    mdReport: buildGlobalBroadcastConsolidateReport({ keywords, fleetStatus: formatFleetStatusBadge(env) })
  };
}
