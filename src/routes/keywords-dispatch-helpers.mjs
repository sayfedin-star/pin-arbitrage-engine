/**
 * src/routes/keywords-dispatch-helpers.mjs
 *
 * Extracted strict workspace ownership & pause verification helpers for
 * `POST /api/keywords/dispatch-workflow` (`<= 200 NL`, 0 SCCs).
 */

import { normalizeFolderMetadata } from '../modules/keywords/folders-crossover-helpers.mjs';
import { isCampaignFolderMetadataPaused } from '../lib/sql-guards.mjs';
import { assertFolderInWorkspace } from '../modules/workspaces/context.mjs';
import { parseStrictPositiveInt } from '../modules/workspaces/entity-lifecycle.mjs';
import { jsonResponse } from '../http/security-and-response.mjs';
import { handleRouteContractError } from './route-contract.mjs';

const WILDCARD_TARGET_TOKENS = new Set(['all', 'cron', '*']);

function parseDispatchTargetKeywords(rawTargetKw) {
  return [...new Set(
    String(rawTargetKw || '')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter((s) => Boolean(s) && !WILDCARD_TARGET_TOKENS.has(s))
  )];
}

async function verifyIntakeBatchInWorkspace(sql, numericWid, batchId) {
  const rows = await sql`
    SELECT tk.id
    FROM tracked_keywords tk
    JOIN workspace_keywords wk ON wk.keyword_id = tk.id
    WHERE wk.workspace_id = ${numericWid}
      AND (
        (wk.metadata->>'intake_batch_id') = ${batchId}
        OR (jsonb_typeof(wk.metadata->'intake_batches') = 'object' AND (wk.metadata->'intake_batches') ? ${batchId})
      )
    LIMIT 1;
  `;
  if (!Array.isArray(rows) || rows.length === 0) {
    return {
      ok: false,
      response: jsonResponse({
        success: false,
        error: 'NOT_FOUND',
        message: 'Intake batch not found in current workspace.'
      }, 404)
    };
  }
  return { ok: true };
}

async function verifyFolderScopedDispatch(sql, { folderIdInput, targetKwList, explicitSerpHarvest, numericWid, env, reply }) {
  const parsedFolder = parseStrictPositiveInt(folderIdInput);
  if (!parsedFolder) {
    return {
      ok: false,
      response: jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer folder_id is required' }, 400)
    };
  }
  let folderRow;
  try {
    folderRow = await assertFolderInWorkspace(sql, parsedFolder, numericWid);
  } catch (err) {
    return { ok: false, response: await handleRouteContractError(err, { env, reply, allowedStatuses: [400, 404, 409] }) };
  }
  const folderMeta = normalizeFolderMetadata(folderRow?.metadata);
  const requestedSerpHarvest = explicitSerpHarvest !== null
    ? explicitSerpHarvest
    : (folderMeta.enable_serp_harvest !== undefined ? Boolean(folderMeta.enable_serp_harvest) : true);
  const effectiveSerpEnabled = folderRow?.serp_crawl_enabled !== false && requestedSerpHarvest;
  if (isCampaignFolderMetadataPaused(folderMeta) || (!effectiveSerpEnabled && folderRow?.velocity_tracking_enabled === false)) {
    return {
      ok: false,
      response: jsonResponse({
        success: false,
        error: 'FOLDER_CRAWLING_PAUSED',
        message: 'Crawling is paused or fleet ingestion is blocked for this campaign. Update Settings & Pruning to resume.'
      }, 409)
    };
  }

  if (targetKwList.length > 0) {
    const linkedRows = await sql`
      SELECT LOWER(tk.keyword) AS kw, COALESCE(kfi.is_active, TRUE) AS item_active
      FROM tracked_keywords tk
      JOIN keyword_folder_items kfi ON kfi.keyword_id = tk.id
      JOIN keyword_folders kf ON kf.id = kfi.folder_id
      WHERE kfi.folder_id = ${parsedFolder}
        AND kfi.workspace_id = ${numericWid}
        AND kf.workspace_id = ${numericWid}
        AND LOWER(tk.keyword) = ANY(${targetKwList});
    `;
    const matchedByKw = new Map();
    for (const row of (Array.isArray(linkedRows) ? linkedRows : [])) {
      const key = String(row?.kw || '').trim().toLowerCase();
      if (!key) continue;
      matchedByKw.set(key, Boolean(matchedByKw.get(key) || row.item_active !== false));
    }
    if (matchedByKw.size !== targetKwList.length) {
      return {
        ok: false,
        response: jsonResponse({
          success: false,
          error: 'NOT_FOUND',
          message: 'Target keyword not found in campaign folder.'
        }, 404)
      };
    }
    if (![...matchedByKw.values()].some(Boolean)) {
      return {
        ok: false,
        response: jsonResponse({
          success: false,
          error: 'FOLDER_CRAWLING_PAUSED',
          message: 'Crawling is paused for the target keyword(s) in this campaign.'
        }, 409)
      };
    }
  } else {
    // KW-4: Reject empty-campaign GHA dispatches before spending a workflow run
    const countRows = await sql`
      SELECT
        COUNT(*)::int AS total_cnt,
        COUNT(*) FILTER (WHERE COALESCE(kfi.is_active, TRUE) = TRUE)::int AS active_cnt
      FROM keyword_folder_items kfi
      WHERE kfi.folder_id = ${parsedFolder}
        AND kfi.workspace_id = ${numericWid};
    `;
    const totalKw = Number(countRows?.[0]?.total_cnt ?? 0);
    const activeKw = Number(countRows?.[0]?.active_cnt ?? 0);
    if (totalKw === 0) {
      return {
        ok: false,
        response: jsonResponse({
          success: false,
          error: 'EMPTY_CAMPAIGN',
          code: 'EMPTY_CAMPAIGN',
          message: 'Cannot dispatch fleet workflow for an empty campaign. Add at least one keyword first.'
        }, 400)
      };
    }
    if (activeKw === 0) {
      return {
        ok: false,
        response: jsonResponse({
          success: false,
          error: 'FOLDER_CRAWLING_PAUSED',
          code: 'FOLDER_CRAWLING_PAUSED',
          message: 'All keywords in this campaign are paused. Resume at least one keyword before dispatching.'
        }, 409)
      };
    }
  }

  return { ok: true, resolvedSerpEnabled: effectiveSerpEnabled };
}

async function verifyTargetKeywordsInWorkspace(sql, { targetKwList, explicitSerpHarvest, numericWid }) {
  const requestedSerpHarvest = explicitSerpHarvest !== null ? explicitSerpHarvest : true;
  const [linkedRows, wsKwRows] = await Promise.all([
    sql`
      SELECT LOWER(tk.keyword) AS kw, kf.metadata, COALESCE(kfi.is_active, TRUE) AS item_active,
        COALESCE(kf.serp_crawl_enabled, TRUE) AS serp_crawl_enabled,
        COALESCE(kf.velocity_tracking_enabled, TRUE) AS velocity_tracking_enabled
      FROM tracked_keywords tk
      JOIN keyword_folder_items kfi ON kfi.keyword_id = tk.id
      JOIN keyword_folders kf ON kf.id = kfi.folder_id
      WHERE LOWER(tk.keyword) = ANY(${targetKwList}) AND kfi.workspace_id = ${numericWid} AND kf.workspace_id = ${numericWid};
    `,
    sql`
      SELECT LOWER(tk.keyword) AS kw, COALESCE(wk.is_active, TRUE) AS is_active
      FROM workspace_keywords wk JOIN tracked_keywords tk ON tk.id = wk.keyword_id
      WHERE wk.workspace_id = ${numericWid} AND LOWER(tk.keyword) = ANY(${targetKwList});
    `
  ]);
  const callerByKw = new Map();
  for (const row of (Array.isArray(linkedRows) ? linkedRows : [])) {
    const key = String(row?.kw || '').trim().toLowerCase();
    if (!key) continue;
    if (!callerByKw.has(key)) callerByKw.set(key, []);
    const paused = isCampaignFolderMetadataPaused(normalizeFolderMetadata(row.metadata)) || row.item_active === false;
    callerByKw.get(key).push({
      serpCrawlEnabled: !paused && row.serp_crawl_enabled !== false && requestedSerpHarvest,
      velocityTrackingEnabled: !paused && row.velocity_tracking_enabled !== false
    });
  }
  const wsKwActiveByKw = new Map();
  for (const row of (Array.isArray(wsKwRows) ? wsKwRows : [])) {
    const key = String(row?.kw || '').trim().toLowerCase();
    if (key) wsKwActiveByKw.set(key, row.is_active !== false);
  }
  const ownedTargets = targetKwList.filter((kw) => callerByKw.has(kw) || wsKwActiveByKw.has(kw));
  if (ownedTargets.length !== targetKwList.length) {
    return {
      ok: false,
      response: jsonResponse({ success: false, error: 'NOT_FOUND', message: 'Target keyword not found in current workspace.' }, 404)
    };
  }
  const hasAnyCrawlable = ownedTargets.some((kw) => {
    const entries = callerByKw.get(kw);
    return entries?.length ? entries.some((e) => e.serpCrawlEnabled || e.velocityTrackingEnabled) : wsKwActiveByKw.get(kw) === true;
  });
  if (!hasAnyCrawlable) {
    return {
      ok: false,
      response: jsonResponse({
        success: false,
        error: 'FOLDER_CRAWLING_PAUSED',
        message: 'Crawling is paused or fleet ingestion is blocked for all campaigns linked to the target keyword(s). Update Settings & Pruning to resume.'
      }, 409)
    };
  }
  const resolvedSerpEnabled = ownedTargets.some((kw) => {
    const entries = callerByKw.get(kw);
    return entries?.length ? entries.some((e) => e.serpCrawlEnabled) : (wsKwActiveByKw.get(kw) === true && requestedSerpHarvest);
  });
  return { ok: true, resolvedSerpEnabled };
}

async function verifyWorkspaceGlobalDispatch(sql, { explicitSerpHarvest, numericWid }) {
  const requestedSerpHarvest = explicitSerpHarvest !== null ? explicitSerpHarvest : true;
  const [linkedRows, wsKwRows] = await Promise.all([
    sql`
      SELECT kfi.keyword_id, kf.metadata, COALESCE(kfi.is_active, TRUE) AS item_active,
        COALESCE(kf.serp_crawl_enabled, TRUE) AS serp_crawl_enabled,
        COALESCE(kf.velocity_tracking_enabled, TRUE) AS velocity_tracking_enabled
      FROM keyword_folder_items kfi
      JOIN keyword_folders kf ON kf.id = kfi.folder_id
      WHERE kfi.workspace_id = ${numericWid} AND kf.workspace_id = ${numericWid};
    `,
    sql`
      SELECT wk.keyword_id, COALESCE(wk.is_active, TRUE) AS is_active
      FROM workspace_keywords wk
      WHERE wk.workspace_id = ${numericWid};
    `
  ]);
  const linkedByKwId = new Map();
  for (const row of (Array.isArray(linkedRows) ? linkedRows : [])) {
    const kid = Number(row?.keyword_id);
    if (!Number.isInteger(kid) || kid <= 0) continue;
    if (!linkedByKwId.has(kid)) linkedByKwId.set(kid, []);
    const paused = isCampaignFolderMetadataPaused(normalizeFolderMetadata(row.metadata)) || row.item_active === false;
    linkedByKwId.get(kid).push({
      serpCrawlEnabled: !paused && row.serp_crawl_enabled !== false && requestedSerpHarvest,
      velocityTrackingEnabled: !paused && row.velocity_tracking_enabled !== false
    });
  }
  const wsKwActiveById = new Map();
  for (const row of (Array.isArray(wsKwRows) ? wsKwRows : [])) {
    const kid = Number(row?.keyword_id);
    if (Number.isInteger(kid) && kid > 0) wsKwActiveById.set(kid, row.is_active !== false);
  }
  const ownedIds = [...new Set([...linkedByKwId.keys(), ...wsKwActiveById.keys()])];
  if (ownedIds.length === 0) {
    return {
      ok: false,
      response: jsonResponse({ success: false, error: 'NOT_FOUND', message: 'No tracked keywords found in current workspace.' }, 404)
    };
  }
  const hasAnyCrawlable = ownedIds.some((kid) => {
    const entries = linkedByKwId.get(kid);
    if (entries?.length) return wsKwActiveById.get(kid) !== false && entries.some((e) => e.serpCrawlEnabled || e.velocityTrackingEnabled);
    return wsKwActiveById.get(kid) === true;
  });
  if (!hasAnyCrawlable) {
    return {
      ok: false,
      response: jsonResponse({
        success: false,
        error: 'FOLDER_CRAWLING_PAUSED',
        message: 'Crawling is paused or fleet ingestion is blocked for all keywords in this workspace. Update Settings & Pruning to resume.'
      }, 409)
    };
  }
  const resolvedSerpEnabled = ownedIds.some((kid) => {
    const entries = linkedByKwId.get(kid);
    if (entries?.length) return wsKwActiveById.get(kid) !== false && entries.some((e) => e.serpCrawlEnabled);
    return wsKwActiveById.get(kid) === true && requestedSerpHarvest;
  });
  return { ok: true, resolvedSerpEnabled };
}

/**
 * Enforces strict fail-closed workspace ownership and pause gating across all 4
 * `POST /api/keywords/dispatch-workflow` targeting modes (folder, keyword(s), batch, global).
 */
export async function verifyKeywordWorkflowDispatchOwnership(sql, {
  folderIdInput,
  targetKw,
  batchId,
  explicitSerpHarvest,
  numericWid,
  env,
  reply
}) {
  const targetKwList = parseDispatchTargetKeywords(targetKw);
  let resolvedSerpEnabled = explicitSerpHarvest !== null ? explicitSerpHarvest : true;

  if (folderIdInput) {
    const folderRes = await verifyFolderScopedDispatch(sql, {
      folderIdInput, targetKwList, explicitSerpHarvest, numericWid, env, reply
    });
    if (!folderRes.ok) return folderRes;
    resolvedSerpEnabled = folderRes.resolvedSerpEnabled;
  } else if (targetKwList.length > 0) {
    const kwRes = await verifyTargetKeywordsInWorkspace(sql, { targetKwList, explicitSerpHarvest, numericWid });
    if (!kwRes.ok) return kwRes;
    resolvedSerpEnabled = kwRes.resolvedSerpEnabled;
  } else if (!batchId) {
    const globalRes = await verifyWorkspaceGlobalDispatch(sql, { explicitSerpHarvest, numericWid });
    if (!globalRes.ok) return globalRes;
    resolvedSerpEnabled = globalRes.resolvedSerpEnabled;
  }

  if (batchId) {
    const batchRes = await verifyIntakeBatchInWorkspace(sql, numericWid, batchId);
    if (!batchRes.ok) return batchRes;
  }

  return { ok: true, resolvedSerpEnabled };
}
