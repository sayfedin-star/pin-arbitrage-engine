/**
 * src/modules/workspaces/campaign-serp-sync.mjs
 *
 * Dual-SERP Campaign Top-N Sync (`syncCampaignTopNSerpPins`) with automatic initial SERP
 * harvesting dispatch when keywords lack a SERP snapshot yet (`< 200 LOC`).
 * Re-exported via `campaign-tracking-service.mjs` and `tracking.mjs`.
 */

import { runInTx, jsonbParam } from '../../db/client.mjs';
import { invalidateFolderCache, invalidateGlobalPulseCache } from '../../lib/cache-registry.mjs';
import { dispatchGitHubWorkflow, resolveGitHubAuth } from '../../http/github-workflow.mjs';
import {
  DEFAULT_WORKSPACE_ID,
  parsePositiveWorkspaceId,
  resolveVerifiedFolder,
  getWorkspaceSettings
} from './context.mjs';

export async function resolveEffectiveCampaignSerpTopN(sql, folder, workspaceId) {
  if (folder?.serp_top_n !== null && folder?.serp_top_n !== undefined && folder?.serp_top_n !== '') {
    const parsed = Math.round(Number(folder.serp_top_n));
    if (Number.isFinite(parsed) && parsed >= 5) {
      return Math.min(100, Math.max(5, parsed));
    }
  }
  const settings = await getWorkspaceSettings(sql, workspaceId);
  const wsDefault = Math.round(Number(settings?.default_serp_top_n ?? 25));
  return Number.isFinite(wsDefault) ? Math.min(100, Math.max(5, wsDefault)) : 25;
}

/**
 * Syncs Top-N active Dual-SERP (`Auth` + `Guest`) pins from all active keywords in a Campaign
 * into `campaign_tracked_pins` (`source_type = 'search'`, `source_ref = 'kw:<id>'`), honoring
 * per-keyword `kfi.serp_top_n`. When uncrawled keywords have no SERP snapshot yet, triggers
 * initial SERP harvesting cleanly.
 */
export async function syncCampaignTopNSerpPins(sql, {
  folderId,
  workspaceId,
  topN = null,
  triggerCrawl = true,
  env = null,
  verifiedFolder = null
} = {}) {
  const folder = await resolveVerifiedFolder(sql, folderId, workspaceId, verifiedFolder);
  const fid = Number(folderId);
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;

  const hasExplicitTopN = topN !== null && topN !== undefined && topN !== '';
  const explicitTopN = hasExplicitTopN
    ? (() => {
        const parsed = Math.round(Number(topN));
        return Number.isFinite(parsed) ? Math.min(100, Math.max(5, parsed)) : 25;
      })()
    : null;
  const effectiveFolderTopN = explicitTopN ?? await resolveEffectiveCampaignSerpTopN(sql, folder, wid);

  const [topSerpRows, uncrawledRows] = await Promise.all([
    sql`
      SELECT DISTINCT ON (ksp.pin_id)
        ksp.pin_id,
        ksp.keyword_id,
        tk.keyword AS seed_query,
        LEAST(COALESCE(ksp.rank_position, 9999), COALESCE(ksp.guest_rank_position, 9999)) AS best_rank
      FROM keyword_folder_items kfi
      JOIN keyword_folders kf ON kf.id = kfi.folder_id AND kf.workspace_id = kfi.workspace_id
      LEFT JOIN workspace_settings ws ON ws.workspace_id = kfi.workspace_id
      JOIN tracked_keywords tk ON tk.id = kfi.keyword_id
      JOIN keyword_serp_positions ksp
        ON ksp.workspace_id = kfi.workspace_id
       AND ksp.keyword_id = kfi.keyword_id
      WHERE kfi.folder_id = ${fid}
        AND kfi.workspace_id = ${wid}
        AND kfi.is_active = TRUE
        AND ksp.is_displaced = FALSE
        AND (
          (ksp.rank_position IS NOT NULL AND ksp.rank_position >= 1
            AND ksp.rank_position <= COALESCE(${explicitTopN}::int, LEAST(100, GREATEST(5, COALESCE(kfi.serp_top_n, kf.serp_top_n, ws.default_serp_top_n, 25)))))
          OR (ksp.guest_rank_position IS NOT NULL AND ksp.guest_rank_position >= 1
            AND ksp.guest_rank_position <= COALESCE(${explicitTopN}::int, LEAST(100, GREATEST(5, COALESCE(kfi.serp_top_n, kf.serp_top_n, ws.default_serp_top_n, 25)))))
        )
        AND ksp.pin_id IS NOT NULL
        AND ksp.pin_id <> ''
        AND NOT EXISTS (
          SELECT 1 FROM keyword_ignored_pins kip
          WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id
        )
      ORDER BY ksp.pin_id ASC, LEAST(COALESCE(ksp.rank_position, 9999), COALESCE(ksp.guest_rank_position, 9999)) ASC;
    `,
    sql`
      SELECT kfi.keyword_id, tk.keyword
      FROM keyword_folder_items kfi
      JOIN tracked_keywords tk ON tk.id = kfi.keyword_id
      LEFT JOIN workspace_keywords wk
        ON wk.workspace_id = kfi.workspace_id
       AND wk.keyword_id = kfi.keyword_id
      WHERE kfi.folder_id = ${fid}
        AND kfi.workspace_id = ${wid}
        AND kfi.is_active = TRUE
        AND wk.last_crawled_at IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM keyword_serp_positions ksp
          WHERE ksp.workspace_id = kfi.workspace_id
            AND ksp.keyword_id = kfi.keyword_id
        )
      ORDER BY kfi.keyword_id ASC;
    `
  ]);

  const validEntries = (Array.isArray(topSerpRows) ? topSerpRows : [])
    .map((r) => ({
      pin_id: String(r.pin_id || '').trim(),
      source_ref: Number.isInteger(Number(r.keyword_id)) && Number(r.keyword_id) > 0
        ? `kw:${Number(r.keyword_id)}`
        : `serp_top_${effectiveFolderTopN}`,
      seed_query: r.seed_query ? String(r.seed_query).trim().slice(0, 240) : null
    }))
    .filter((r) => /^[0-9]{10,30}$/.test(r.pin_id))
    .sort((a, b) => a.pin_id.localeCompare(b.pin_id));

  const pinIds = validEntries.map((e) => e.pin_id);
  const uncrawledKeywords = Array.isArray(uncrawledRows) ? uncrawledRows : [];

  let syncedCount = 0;
  let deactivatedCount = 0;

  await runInTx(sql, async (tx) => {
    if (validEntries.length > 0) {
      const upserted = await tx`
        INSERT INTO campaign_tracked_pins (
          folder_id, workspace_id, pin_id, source_type, source_ref, seed_query, is_active, added_at
        )
        SELECT
          ${fid}, ${wid}, e.pin_id, 'search', e.source_ref, e.seed_query, TRUE, NOW()
        FROM jsonb_to_recordset(${jsonbParam(tx, validEntries)}) AS e(
          pin_id text, source_ref text, seed_query text
        )
        WHERE EXISTS (SELECT 1 FROM universal_master_pins ump WHERE ump.pin_id = e.pin_id)
        ORDER BY e.pin_id ASC
        ON CONFLICT (folder_id, pin_id, source_type) DO UPDATE SET
          is_active = TRUE,
          source_ref = COALESCE(NULLIF(EXCLUDED.source_ref, ''), campaign_tracked_pins.source_ref),
          seed_query = COALESCE(NULLIF(EXCLUDED.seed_query, ''), campaign_tracked_pins.seed_query)
        RETURNING pin_id;
      `;
      syncedCount = Array.isArray(upserted) ? upserted.length : 0;

      const staleRows = await tx`
        UPDATE campaign_tracked_pins
        SET is_active = FALSE
        WHERE folder_id = ${fid}
          AND workspace_id = ${wid}
          AND source_type = 'search'
          AND is_active = TRUE
          AND NOT (pin_id = ANY(${pinIds}::text[]))
        RETURNING pin_id;
      `;
      deactivatedCount = Array.isArray(staleRows) ? staleRows.length : 0;
    } else if (uncrawledKeywords.length === 0) {
      const staleRows = await tx`
        UPDATE campaign_tracked_pins
        SET is_active = FALSE
        WHERE folder_id = ${fid}
          AND workspace_id = ${wid}
          AND source_type = 'search'
          AND is_active = TRUE
        RETURNING pin_id;
      `;
      deactivatedCount = Array.isArray(staleRows) ? staleRows.length : 0;
    }
  });

  // Trigger initial SERP harvesting when keywords have no SERP snapshot yet
  let crawlTriggered = false;
  let crawlStatus = null;
  if (triggerCrawl && uncrawledKeywords.length > 0 && folder?.serp_crawl_enabled !== false) {
    const ghAuth = resolveGitHubAuth(env, { allowPat: true });
    if (ghAuth?.token) {
      const dispatchRes = await dispatchGitHubWorkflow(env, {
        workflowFile: 'keyword-intelligence-velocity.yml',
        allowPat: true,
        timeoutMs: 8000,
        inputs: {
          target_keyword: '',
          folder_id: String(fid),
          workspace_id: String(wid),
          crawl_scope: 'active_serp',
          max_pins: String(effectiveFolderTopN),
          max_serp_pins: String(effectiveFolderTopN),
          max_catalog_inspect: '0',
          enable_serp_harvest: 'true'
        }
      }).catch((err) => ({ ok: false, error: err?.message || String(err) }));
      crawlTriggered = Boolean(dispatchRes?.ok);
      crawlStatus = crawlTriggered ? 'fleet_dispatched' : (dispatchRes?.error || 'dispatch_failed');
    } else {
      crawlStatus = 'github_token_missing';
    }
  }

  invalidateFolderCache(fid, wid);
  await invalidateGlobalPulseCache(wid, fid).catch(() => {});

  return {
    synced: syncedCount,
    deactivated: deactivatedCount,
    top_n: effectiveFolderTopN,
    folder_id: fid,
    workspace_id: wid,
    source_type: 'search',
    uncrawled_keywords_count: uncrawledKeywords.length,
    crawl_triggered: crawlTriggered,
    crawl_status: crawlStatus
  };
}
