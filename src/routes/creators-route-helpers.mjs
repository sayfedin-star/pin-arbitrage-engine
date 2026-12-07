/**
 * src/routes/creators-route-helpers.mjs
 *
 * Shared helpers for `src/routes/creators-*.mjs` route plugins.
 */

import { DEFAULT_WORKSPACE_ID, resolveActivePinterestCookie } from '../modules/workspaces/context.mjs';
import { normalizeFolderMetadata } from '../modules/keywords/folders-crossover-helpers.mjs';
import { invalidateFolderCache, invalidateGlobalPulseCache } from '../lib/cache-registry.mjs';
import {
  clampLimit,
  guardDirectModeCircuitBreaker,
  invalidateWorkspaceEdgeCache,
  jsonResponse
} from '../http/security-and-response.mjs';
import { dispatchGitHubWorkflow, resolveGitHubAuth, validateWorkflowChoiceInputs } from '../http/github-workflow.mjs';
import { normalizePinterestUsername, toSafePrimitiveString } from '../domain/normalizers.mjs';
import {
  checkCreatorOwnership,
  resolveCreatorBatchOrSingleTargets,
  resolveCreatorTarget,
  resolveExplicitNonEmptyString,
  resolveExplicitStrictId,
  validateOptionalFolderParam,
  verifyRequiredCreatorTarget
} from './creators-target-helpers.mjs';
import { assertFullSweepOrUpgrade } from './creators-dispatch-helpers.mjs';

export {
  checkCreatorOwnership,
  guardDirectModeCircuitBreaker,
  resolveCreatorBatchOrSingleTargets,
  resolveCreatorTarget,
  resolveExplicitNonEmptyString,
  resolveExplicitStrictId,
  validateOptionalFolderParam,
  verifyRequiredCreatorTarget
};

export const CLIENT_COOKIE_FORBIDDEN_PAYLOAD = {
  ok: false,
  error: 'CLIENT_COOKIE_FORBIDDEN',
  message: 'Client-supplied cookies are rejected; workspace cookies are resolved server-side.'
};

export function hasForbiddenClientCookie(body) {
  if (!body || body.cookie === undefined || body.cookie === null) return false;
  return typeof body.cookie === 'string' ? body.cookie.trim() !== '' : true;
}

export async function resolveWorkspaceCookieForCreators(sql, workspaceId, env) {
  const numericWid = Number(workspaceId) || DEFAULT_WORKSPACE_ID;
  const resolved = await resolveActivePinterestCookie(sql, { workspaceId: numericWid, env });
  return resolved?.rawCookie || '';
}

export async function invalidateCreatorsCache(workspaceId) {
  const numericWid = Number(workspaceId) || DEFAULT_WORKSPACE_ID;
  invalidateFolderCache(null, numericWid);
  await invalidateWorkspaceEdgeCache(
    numericWid,
    'creators', 'folders', 'pinarchive', 'topics', 'settings',
    'domains:leaderboard', 'domains:dossier', 'search:autocomplete'
  );
  await Promise.resolve(invalidateGlobalPulseCache(numericWid)).catch(() => {});
}

function isFolderPausedForCreators(meta = {}) {
  return Boolean(
    meta.pause_competitors || meta.pause_crawlers || meta.is_crawler_paused ||
    meta.crawler_paused || meta.block_fleet || meta.block_gha_fleet ||
    ['paused', 'archived'].includes(String(meta.status || '').toLowerCase())
  );
}

/**
 * Dispatches creator board/pin/full sweeps to GitHub Actions (`crawler-pipeline.yml`)
 * so Fastify on VPS makes ZERO direct Pinterest HTTP calls in default fleet mode.
 */
export async function dispatchCreatorFleetSweep(env, {
  owned,
  fallbackTarget,
  numericWid,
  modeLabel = 'full-sweep',
  crawlMode = 'sharded_boards',
  targetBoards = ''
}) {
  const cleanTargetUsername = normalizePinterestUsername(owned?.username || fallbackTarget) ||
    String(owned?.username || fallbackTarget || '').replace(/^@+/, '').trim();
  const resolvedCrawlMode = crawlMode === 'pulse_only' || crawlMode === 'refresh' || crawlMode === 'discovery'
    ? crawlMode
    : 'sharded_boards';
  const inputs = {
    target_account: cleanTargetUsername,
    crawl_mode: resolvedCrawlMode,
    workspace_id: String(numericWid),
    ...(resolvedCrawlMode === 'pulse_only' ? { max_pages: '1' } : {}),
    ...(String(targetBoards || '').trim() ? { target_boards: String(targetBoards).trim() } : {})
  };
  const dRes = await dispatchGitHubWorkflow(env, {
    workflowFile: 'crawler-pipeline.yml',
    inputs,
    allowPat: true
  });
  if (dRes?.ok) {
    return jsonResponse({
      success: true,
      accepted: true,
      queued: true,
      dispatched: true,
      execution_mode: 'fleet',
      mode: modeLabel,
      workflow: 'crawler-pipeline.yml',
      crawl_mode: resolvedCrawlMode,
      workspace_id: numericWid,
      target: cleanTargetUsername,
      ...(inputs.target_boards ? { target_boards: inputs.target_boards } : {}),
      message: `Creator ${modeLabel} dispatched to GitHub Actions fleet for @${cleanTargetUsername}.`
    }, 202, 0);
  }
  if (dRes?.missingToken) {
    return jsonResponse({
      success: false,
      error: 'GITHUB_TOKEN_MISSING',
      execution_mode: 'fleet',
      message: dRes.error || 'GITHUB_TOKEN is not configured; cannot dispatch creator sweep to GitHub Actions fleet.'
    }, 503, 0);
  }
  return jsonResponse({
    success: false,
    error: dRes?.error || 'GITHUB_DISPATCH_FAILED',
    execution_mode: 'fleet'
  }, dRes?.status || 502, 0);
}

export function resolveRequestedCreatorCrawlMode(body, fallback = 'sharded_boards') {
  if (body?.pulse_only === true || body?.sweep_mode === 'metrics_only') return 'pulse_only';
  const raw = typeof body?.crawl_mode === 'string' ? body.crawl_mode.trim().toLowerCase() : '';
  if (raw === 'pulse_only' || raw === 'refresh' || raw === 'discovery' || raw === 'sharded_boards') return raw;
  return fallback;
}

/**
 * Dispatches a batch of pre-validated owned creators to `crawler-pipeline.yml`
 * with zero direct VPS Pinterest HTTP calls.
 */
export async function dispatchCreatorFleetSweepBatch(env, { ownedTargets = [], numericWid, modeLabel = 'fast-refresh', crawlMode = 'sharded_boards' }) {
  const { token: ghToken } = resolveGitHubAuth(env, { allowPat: true });
  if (!ghToken) {
    return jsonResponse({
      success: false,
      error: 'GITHUB_TOKEN_MISSING',
      execution_mode: 'fleet',
      message: 'GITHUB_TOKEN is not configured; cannot dispatch creator batch sweep to GitHub Actions fleet.'
    }, 503, 0);
  }
  const resolvedCrawlMode = crawlMode === 'pulse_only' || crawlMode === 'refresh' || crawlMode === 'discovery'
    ? crawlMode
    : 'sharded_boards';
  const results = [];
  for (const item of ownedTargets) {
    const targetUser = normalizePinterestUsername(item?.owned?.username || item?.rawId) ||
      String(item?.owned?.username || item?.rawId || '').replace(/^@+/, '').trim();
    const dRes = await dispatchGitHubWorkflow(env, {
      workflowFile: 'crawler-pipeline.yml',
      inputs: {
        target_account: targetUser,
        crawl_mode: resolvedCrawlMode,
        workspace_id: String(numericWid),
        ...(resolvedCrawlMode === 'pulse_only' ? { max_pages: '1' } : {})
      },
      allowPat: true
    });
    results.push({ id: item?.rawId, target: targetUser, ok: Boolean(dRes?.ok), ...(dRes?.ok ? {} : { error: dRes?.error || 'GITHUB_DISPATCH_FAILED' }) });
  }
  const dispatchedCount = results.filter((r) => r.ok).length;
  return jsonResponse({
    success: dispatchedCount > 0,
    accepted: dispatchedCount > 0,
    queued: dispatchedCount > 0,
    dispatched: dispatchedCount > 0,
    execution_mode: 'fleet',
    mode: modeLabel,
    workflow: 'crawler-pipeline.yml',
    crawl_mode: resolvedCrawlMode,
    workspace_id: numericWid,
    dispatched_count: dispatchedCount,
    count: ownedTargets.length,
    results
  }, dispatchedCount > 0 ? 202 : 502, 0);
}

/**
 * Dispatches a single-pin related crawl to `related-pins-crawler.yml`
 * (`mode: 'account_quick'`) with zero direct VPS Pinterest HTTP calls.
 */
export async function dispatchCreatorRelatedSweep(env, { owned, fallbackTarget, pinId, numericWid }) {
  const cleanTargetUsername = normalizePinterestUsername(owned?.username || fallbackTarget) ||
    String(owned?.username || fallbackTarget || '').replace(/^@+/, '').trim();
  const dRes = await dispatchGitHubWorkflow(env, {
    workflowFile: 'related-pins-crawler.yml',
    inputs: {
      mode: 'account_quick',
      target_account: cleanTargetUsername,
      pin_ids: String(pinId),
      max_pages: '2',
      workspace_id: String(numericWid)
    },
    allowPat: true
  });
  if (dRes?.ok) {
    return jsonResponse({
      success: true,
      accepted: true,
      queued: true,
      dispatched: true,
      execution_mode: 'fleet',
      mode: 'account_quick',
      workflow: 'related-pins-crawler.yml',
      workspace_id: numericWid,
      target: cleanTargetUsername,
      pin_id: String(pinId),
      message: `Related pins quick crawl dispatched to GitHub Actions for @${cleanTargetUsername}.`
    }, 202, 0);
  }
  if (dRes?.missingToken) {
    return jsonResponse({
      success: false,
      error: 'GITHUB_TOKEN_MISSING',
      execution_mode: 'fleet',
      message: dRes.error || 'GITHUB_TOKEN is not configured; cannot dispatch related pins sweep to GitHub Actions fleet.'
    }, 503, 0);
  }
  return jsonResponse({
    success: false,
    error: dRes?.error || 'GITHUB_DISPATCH_FAILED',
    execution_mode: 'fleet'
  }, dRes?.status || 502, 0);
}

export async function handleDispatchCreatorCrawl(request) {
  const { sql, workspaceId, env, searchParams } = request.paeApi;
  const body = await request.json().catch(() => ({}));
  const folderCheck = await validateOptionalFolderParam(sql, body, searchParams, ['folder_id', 'folderId'], workspaceId);
  if (!folderCheck.ok) return jsonResponse(folderCheck.payload, folderCheck.status);
  if (folderCheck.folderRow) {
    const folderMeta = normalizeFolderMetadata(folderCheck.folderRow?.metadata);
    if (folderMeta.pause_competitors || folderMeta.block_fleet || folderMeta.block_gha_fleet || ['paused', 'archived'].includes(String(folderMeta.status || '').toLowerCase())) {
      return jsonResponse({ success: false, error: 'FOLDER_COMPETITORS_PAUSED', message: 'Competitor crawling is paused or fleet ingestion is blocked for this campaign.' }, 409);
    }
  }
  if (body.crawl_mode !== undefined && body.crawl_mode !== null && (typeof body.crawl_mode !== 'string' || !body.crawl_mode.trim())) {
    return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Invalid crawl_mode.' }, 400);
  }
  const dispatchMode = body.crawl_mode ? body.crawl_mode.trim() : 'discovery';
  const choiceCheck = validateWorkflowChoiceInputs('crawler-pipeline.yml', { crawl_mode: dispatchMode });
  if (!choiceCheck.ok) {
    return jsonResponse({
      success: false,
      error: choiceCheck.code || 'BAD_REQUEST',
      message: choiceCheck.message
    }, choiceCheck.status || 400);
  }
  const rawTargetBoards = body.target_boards !== undefined ? body.target_boards : body.boards;
  if (rawTargetBoards !== undefined && rawTargetBoards !== null && typeof rawTargetBoards !== 'string' && typeof rawTargetBoards !== 'number' && !Array.isArray(rawTargetBoards)) {
    return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'target_boards must be a string or array of strings.' }, 400);
  }
  const targetBoardsStr = Array.isArray(rawTargetBoards)
    ? rawTargetBoards.map((b) => toSafePrimitiveString(b).trim()).filter(Boolean).join(',')
    : toSafePrimitiveString(rawTargetBoards).trim();
  const numericWid = Number(workspaceId) || DEFAULT_WORKSPACE_ID;
  const resolvedTargets = await resolveCreatorBatchOrSingleTargets(sql, body, searchParams, numericWid, {
    allowUsernamesArray: true,
    missingMessage: 'username, target_account, or competitor_id is required'
  });
  if (!resolvedTargets.ok) return resolvedTargets.response;
  const sweepGate = await assertFullSweepOrUpgrade(sql, {
    owned: resolvedTargets.isBatch ? null : resolvedTargets.owned,
    ownedTargets: resolvedTargets.isBatch ? resolvedTargets.ownedTargets : null,
    body,
    workspaceId: numericWid,
    crawlMode: dispatchMode
  });
  if (!sweepGate.ok) return sweepGate.response;
  if (sweepGate.upgraded) await invalidateCreatorsCache(numericWid);
  const usernames = resolvedTargets.isBatch
    ? resolvedTargets.ownedTargets.map((item) => normalizePinterestUsername(item.owned?.username || item.rawId) || String(item.rawId))
    : [normalizePinterestUsername(resolvedTargets.owned?.username || resolvedTargets.singleResolved.target) || String(resolvedTargets.singleResolved.target)];
  const { token: ghToken } = resolveGitHubAuth(env, { allowPat: true });
  if (!ghToken) {
    return jsonResponse({
      success: false,
      error: 'GITHUB_TOKEN_MISSING',
      message: 'GITHUB_TOKEN secret is not configured in server environment.'
    }, 503);
  }

  const isPulseOnly = dispatchMode === 'pulse_only';
  const defaultMaxPages = isPulseOnly ? 1 : (dispatchMode === 'refresh' ? 10 : dispatchMode === 'discovery' ? 3 : 500);
  const rawMaxPages = (typeof body.max_pages === 'number' || typeof body.max_pages === 'string') ? Number(body.max_pages) : NaN;
  const maxPages = isPulseOnly
    ? '1'
    : String(Number.isFinite(rawMaxPages) && rawMaxPages > 0 ? Math.min(Math.floor(rawMaxPages), 500) : defaultMaxPages);
  const personalOnly = String(body.personal_boards_only !== false);

  const results = [];
  for (const targetUser of usernames) {
    const dRes = await dispatchGitHubWorkflow(env, {
      workflowFile: 'crawler-pipeline.yml',
      inputs: {
        target_account: targetUser,
        folder_id: folderCheck.folderId !== null ? String(folderCheck.folderId) : '',
        target_boards: isPulseOnly ? '' : targetBoardsStr,
        crawl_mode: dispatchMode,
        max_pages: maxPages,
        personal_boards_only: personalOnly,
        workspace_id: String(numericWid)
      },
      allowPat: true
    });
    results.push(dRes.ok ? { username: targetUser, ok: true } : { username: targetUser, ok: false, error: dRes.error });
  }
  const successCount = results.filter((r) => r.ok).length;
  const modeLabel = isPulseOnly
    ? 'Lightweight Profile Pulse'
    : dispatchMode === 'refresh'
      ? 'Winning Pins Refresh'
      : dispatchMode === 'discovery'
        ? `Recent Pins Discovery (${maxPages} pages)`
        : `Full Catalog & Boards (${maxPages} pages)`;
  return jsonResponse({
    success: successCount > 0, dispatched_count: successCount, total: usernames.length,
    crawl_mode: dispatchMode, max_pages: maxPages, workspace_id: numericWid,
    message: `${modeLabel} dispatched successfully on GitHub Actions for ${successCount} creator(s)!`,
    results
  }, successCount > 0 ? 200 : 500);
}

export function parseCreatorAllPinsQueryParams(searchParams, { workspaceId, idOrUser, username }) {
  return {
    workspace_id: workspaceId,
    idOrUser,
    username,
    search: searchParams.get('search') || searchParams.get('q') || '',
    board: searchParams.get('board') || searchParams.get('board_name') || searchParams.get('slug') || '',
    board_id: searchParams.get('board_id') || '',
    min_saves: searchParams.get('min_saves') ?? '',
    max_saves: searchParams.get('max_saves') ?? '',
    min_repins: searchParams.get('min_repins') ?? '',
    max_repins: searchParams.get('max_repins') ?? '',
    min_age_days: searchParams.get('min_age_days') ?? '',
    max_age_days: searchParams.get('max_age_days') ?? '',
    min_velocity: searchParams.get('min_velocity') ?? searchParams.get('min_velocity_24h') ?? '',
    link_filter: searchParams.get('link_filter') || searchParams.get('link_state') || 'all',
    sort: searchParams.get('sort') || 'saves_desc',
    page: Number(searchParams.get('page') || 1),
    limit: clampLimit(searchParams.get('limit'), 50, 1000),
    qualified_only: searchParams.get('qualified_only') === 'true',
    product_only: searchParams.get('product_only') === 'true',
    articles_only: searchParams.get('articles_only') === 'true',
    ranked_only: searchParams.get('ranked_only') === 'true',
    stage: searchParams.get('stage') || '',
    high_velocity: searchParams.get('high_velocity') === 'true',
    changed_only: searchParams.get('changed_only') === 'true',
    scope: searchParams.get('scope') || 'official'
  };
}

export async function handleDispatchRelatedWorkflow(request) {
  const { sql, workspaceId, env, searchParams } = request.paeApi;
  const body = await request.json().catch(() => ({}));
  const folderCheck = await validateOptionalFolderParam(sql, body, searchParams, ['folder_id', 'folderId'], workspaceId);
  if (!folderCheck.ok) return jsonResponse(folderCheck.payload, folderCheck.status);
  if (folderCheck.folderRow && isFolderPausedForCreators(normalizeFolderMetadata(folderCheck.folderRow?.metadata))) {
    return jsonResponse({ success: false, error: 'FOLDER_COMPETITORS_PAUSED', message: 'Competitor crawling is paused or fleet ingestion is blocked for this campaign.' }, 409);
  }
  const resolved = resolveCreatorTarget(body, searchParams);
  if (!resolved.ok) return jsonResponse(resolved.payload, resolved.status);
  if (resolved.target === '') return jsonResponse({ error: 'username or competitor_id is required' }, 400);
  const numericWid = Number(workspaceId) || DEFAULT_WORKSPACE_ID;
  const own = await checkCreatorOwnership(sql, resolved, numericWid);
  if (!own.ok) return jsonResponse(own.payload, own.status);
  const username = normalizePinterestUsername(own.owned?.username || resolved.target) || String(resolved.target);
  if (folderCheck.folderId === null) {
    const cleanLower = username.toLowerCase();
    const [wwRow] = await sql`
      SELECT 1 FROM workspace_watchlist
      WHERE workspace_id = ${numericWid} AND entity_type = 'creator'
        AND LOWER(entity_key) = ${cleanLower}
      LIMIT 1;
    `;
    if (!wwRow) {
      const linkedFolders = await sql`
        SELECT kf.metadata FROM folder_competitor_items fci
        JOIN competitor_profiles cp ON cp.id = fci.competitor_id
        JOIN keyword_folders kf ON kf.id = fci.folder_id
        WHERE kf.workspace_id = ${numericWid} AND LOWER(LTRIM(BTRIM(cp.username), '@')) = ${cleanLower};
      `;
      if (Array.isArray(linkedFolders) && linkedFolders.length > 0 && linkedFolders.every((row) => isFolderPausedForCreators(normalizeFolderMetadata(row?.metadata)))) {
        return jsonResponse({
          success: false, error: 'FOLDER_COMPETITORS_PAUSED',
          message: 'Competitor crawling is paused or fleet ingestion is blocked across all campaigns linked to this creator.'
        }, 409);
      }
    }
  }
  const rawPinInput = body.pin_ids !== undefined ? body.pin_ids : body.pins;
  if (rawPinInput !== undefined && rawPinInput !== null && typeof rawPinInput !== 'string' && typeof rawPinInput !== 'number' && !Array.isArray(rawPinInput)) {
    return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'pin_ids must be a string or array of pin IDs.' }, 400);
  }
  const pinIdsInputStr = Array.isArray(rawPinInput)
    ? rawPinInput.map((p) => toSafePrimitiveString(p).trim()).filter(Boolean).join(',')
    : toSafePrimitiveString(rawPinInput).trim();
  const rawQuickPagesVal = body.max_pages ?? body.max_pages_per_seed;
  const rawQuickPages = (typeof rawQuickPagesVal === 'number' || typeof rawQuickPagesVal === 'string') ? Number(rawQuickPagesVal) : NaN;
  const maxPages = String(Number.isFinite(rawQuickPages) && rawQuickPages > 0 ? Math.min(Math.floor(rawQuickPages), 20) : 2);
  const dRes = await dispatchGitHubWorkflow(env, {
    workflowFile: 'related-pins-crawler.yml',
    inputs: {
      mode: 'account_quick',
      target_account: username,
      pin_ids: pinIdsInputStr,
      max_pages: maxPages,
      workspace_id: String(numericWid)
    },
    allowPat: true
  });
  if (dRes.ok) {
    return jsonResponse({
      success: true, workflow: 'related-pins-crawler.yml', mode: 'account_quick',
      target_account: username, max_pages: maxPages, workspace_id: numericWid,
      message: `Related Pins Crawler (account_quick) dispatched successfully on GitHub Actions for @${username}!`
    });
  }
  return jsonResponse({
    success: false,
    error: dRes.missingToken ? 'GITHUB_TOKEN_MISSING' : dRes.error,
    message: dRes.error
  }, dRes.missingToken ? 503 : (dRes.status || 502));
}
