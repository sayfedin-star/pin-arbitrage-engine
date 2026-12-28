/**
 * src/modules/related-pins/seed-deep-dispatch.mjs
 *
 * Canonical Manual Related Pins Workflow Dispatcher (`<= 220 NL`, 0 SCCs):
 * - Single SSOT for `POST /api/related-pins/extract` (`mode: 'seed_deep'`, `trigger_source: 'manual'`).
 * - Strict `1..50` pin batch cap (`scope: 'explicit' | 'watchlist_all'`), zero silent server truncation.
 * - Pre-flights folder/pin workspace ownership & GitHub credentials before mutating DB state.
 * - Atomically claims 90m `cluster_seeds` pre-dispatch leases (`DISPATCH_LEASE_TTL_MINUTES = 90`,
 *   returning `409 SEED_LEASE_ACTIVE` if `0` seeds are claimable when `force_recrawl` is `false`),
 *   dispatches **1** `related-pins-crawler.yml` run with the 8 declared inputs, and rolls back
 *   leases + newly inserted `campaign_pin_graph_seeds` if GitHub dispatch fails.
 */

import crypto from 'node:crypto';
import { runInTx } from '../../db/client.mjs';
import { dispatchGitHubWorkflow, resolveGitHubAuth } from '../../http/github-workflow.mjs';
import { createHttpError, isValidPinId, redactSecrets } from '../../http/security-and-response.mjs';
import {
  DEFAULT_WORKSPACE_ID,
  resolveVerifiedFolder,
  parsePositiveWorkspaceId
} from '../workspaces/context.mjs';
import { assertPinVisibleWithAnchor, queryWorkspaceOwnedPinIds } from '../workspaces/ownership-sql.mjs';
import {
  DISPATCH_LEASE_TTL_MINUTES,
  parseOptionalLeaseUuid,
  claimClusterSeedDispatchLeasesTx,
  rollbackClaimedDispatchLease
} from './seed-drain-lease.mjs';

const RELATED_CRAWLER_WORKFLOW = 'related-pins-crawler.yml';
export const MAX_MANUAL_RELATED_EXTRACT_PINS = 50;
const VALID_SEED_SOURCE_TYPES = new Set(['manual', 'trigger', 'newborn', 'search']);

function normalizeStrictManualSeedPinIds(pinIds) {
  if (!Array.isArray(pinIds) || pinIds.length === 0 || pinIds.length > MAX_MANUAL_RELATED_EXTRACT_PINS) {
    throw createHttpError(
      400,
      `Provide pin_ids as a non-empty array of 1 to ${MAX_MANUAL_RELATED_EXTRACT_PINS} valid numeric pin_id values (10-30 digits).`,
      { code: 'BAD_REQUEST' }
    );
  }
  if (pinIds.some((id) => (typeof id !== 'string' && typeof id !== 'number') || !isValidPinId(String(id).trim()))) {
    throw createHttpError(400, 'Provide valid numeric pin_id values (10-30 digits).', { code: 'BAD_REQUEST' });
  }
  return Array.from(new Set(pinIds.map((id) => String(id).trim()))).sort((a, b) => a.localeCompare(b));
}

function preflightRelatedFleetAuth(env) {
  const { githubToken, githubRepo } = resolveGitHubAuth(env, { allowPat: true });
  if (githubToken && githubRepo) return null;
  return {
    ok: false,
    status: 503,
    missingToken: !githubToken,
    error: !githubToken ? 'GITHUB_TOKEN_MISSING' : 'GITHUB_REPOSITORY_MISSING',
    message: !githubToken
      ? 'GITHUB_TOKEN or GITHUB_PAT is required to dispatch Related Pins Fleet (`related-pins-crawler.yml`).'
      : 'Missing GITHUB_REPOSITORY in environment.'
  };
}

function dispatchRelatedCrawlerWorkflow(env, {
  seedPinIds = null, leadPinId = '', maxPages, workspaceId, folderId = null, forceRecrawl = false, dispatchLeaseToken
}) {
  const cleanLeaseToken = parseOptionalLeaseUuid(dispatchLeaseToken);
  const seedCsv = Array.isArray(seedPinIds) && seedPinIds.length > 0
    ? seedPinIds.map((id) => String(id).trim()).filter(Boolean).join(',')
    : String(leadPinId || '').trim();
  return dispatchGitHubWorkflow(env, {
    workflowFile: RELATED_CRAWLER_WORKFLOW,
    allowPat: true,
    timeoutMs: 10_000,
    inputs: {
      mode: 'seed_deep',
      seed_pin_id: seedCsv,
      max_pages: String(maxPages),
      workspace_id: String(workspaceId),
      folder_id: folderId !== null ? String(folderId) : '',
      force_recrawl: forceRecrawl ? 'true' : 'false',
      trigger_source: 'manual',
      dispatch_lease_token: cleanLeaseToken || ''
    }
  });
}

function buildDispatchErrorResult(ghRes, fallbackMsg = 'Failed to dispatch related-pins-crawler.yml workflow.') {
  return {
    ok: false,
    status: ghRes.missingToken ? 503 : (ghRes.status || 502),
    missingToken: Boolean(ghRes.missingToken),
    error: ghRes.missingToken ? 'GITHUB_TOKEN_MISSING' : 'DISPATCH_FAILED',
    message: redactSecrets(ghRes.error || fallbackMsg)
  };
}

async function resolveWatchlistAllSeedPinIds(sql, wid) {
  if (typeof sql !== 'function') return [];
  const rows = await sql`
    SELECT entity_key
    FROM workspace_watchlist
    WHERE workspace_id = ${wid}
      AND entity_type = 'pin'
      AND is_paused = FALSE
    ORDER BY last_swept_at ASC NULLS FIRST, created_at ASC, entity_key ASC
    LIMIT ${MAX_MANUAL_RELATED_EXTRACT_PINS};
  `;
  return Array.from(new Set(
    (Array.isArray(rows) ? rows : [])
      .map((r) => String(r?.entity_key || '').trim())
      .filter((id) => isValidPinId(id))
  )).sort((a, b) => a.localeCompare(b));
}

async function assertExplicitPinsOwnedInWorkspace(sql, cleanPinIds, wid) {
  if (typeof sql !== 'function') return;
  if (cleanPinIds.length === 1) {
    await assertPinVisibleWithAnchor(sql, cleanPinIds[0], wid);
    return;
  }
  const ownedSet = await queryWorkspaceOwnedPinIds(sql, cleanPinIds, wid);
  const missingPin = cleanPinIds.find((pid) => !ownedSet.has(pid));
  if (missingPin) {
    throw createHttpError(404, `Pin ${missingPin} not found in current workspace`, { code: 'NOT_FOUND' });
  }
}

/**
 * Atomically pre-leases `1..50` workspace-owned seed pin(s) in `cluster_seeds` (90m lease,
 * optional `campaign_pin_graph_seeds` enrollment when `folderId` is supplied) and dispatches
 * **1** `related-pins-crawler.yml` workflow run (`mode: 'seed_deep'`, `trigger_source: 'manual'`).
 */
export async function launchManualRelatedSeedDeep(sql, {
  workspaceId = DEFAULT_WORKSPACE_ID,
  folderId = null,
  pinIds = [],
  scope = 'explicit',
  maxPages = 20,
  forceRecrawl = false,
  sourceType = 'manual',
  env = null,
  verifiedFolder = null,
  verifiedPinOwnership = false
} = {}) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const cleanScope = scope === 'watchlist_all' ? 'watchlist_all' : 'explicit';
  const cleanSource = VALID_SEED_SOURCE_TYPES.has(String(sourceType || '').trim().toLowerCase())
    ? String(sourceType).trim().toLowerCase()
    : 'manual';

  const fid = folderId !== null && folderId !== undefined && folderId !== '' ? Number(folderId) : null;
  if (fid !== null) {
    if (!Number.isInteger(fid) || fid <= 0) {
      throw createHttpError(400, 'Valid positive integer folder_id is required.', { code: 'BAD_REQUEST' });
    }
    await resolveVerifiedFolder(sql, fid, wid, verifiedFolder);
  }

  let cleanPinIds;
  if (cleanScope === 'watchlist_all') {
    cleanPinIds = await resolveWatchlistAllSeedPinIds(sql, wid);
    if (cleanPinIds.length === 0) {
      return {
        ok: false,
        status: 409,
        error: 'NO_ELIGIBLE_WATCHLIST_PINS',
        code: 'NO_ELIGIBLE_WATCHLIST_PINS',
        message: 'No active unpaused Watchlist Pins available to extract in this workspace.'
      };
    }
  } else {
    cleanPinIds = normalizeStrictManualSeedPinIds(pinIds);
    if (fid === null && !verifiedPinOwnership) await assertExplicitPinsOwnedInWorkspace(sql, cleanPinIds, wid);
  }

  const clampedPages = Math.max(1, Math.min(200, Math.round(Number(maxPages) || 20)));
  // Pre-flight GitHub token validation strictly before mutating DB seed/lease state
  const authErr = preflightRelatedFleetAuth(env);
  if (authErr) return authErr;

  const dispatchLeaseToken = crypto.randomUUID();
  const forceFlag = Boolean(forceRecrawl);
  let claimedPinIds = cleanPinIds;
  let newlyInsertedCpgsPinIds = [];
  let requeuedFailedCpgsPinIds = [];
  let requeuedCrawledCpgsPinIds = [];

  if (typeof sql === 'function') {
    const claimOut = await runInTx(sql, async (tx) => {
      const claimed = await claimClusterSeedDispatchLeasesTx(tx, {
        pinIds: cleanPinIds,
        dispatchLeaseToken,
        fallbackPrefix: cleanScope === 'watchlist_all' ? 'Watchlist Pin' : 'Pin',
        ttlMinutes: DISPATCH_LEASE_TTL_MINUTES,
        allowOverrideActiveLease: forceFlag
      });
      if (claimed.length === 0 || fid === null) {
        return { claimed, newlyInserted: [], requeuedFailed: [], requeuedCrawled: [] };
      }

      const existingRows = await tx`
        SELECT seed_pin_id, status
        FROM campaign_pin_graph_seeds
        WHERE folder_id = ${fid}
          AND workspace_id = ${wid}
          AND seed_pin_id = ANY(${claimed}::text[])
        FOR UPDATE;
      `;
      const existingStatusByPin = new Map(
        (Array.isArray(existingRows) ? existingRows : []).map((r) => [String(r?.seed_pin_id || '').trim(), String(r?.status || '')])
      );
      const newlyInserted = claimed.filter((pid) => !existingStatusByPin.has(pid));
      const requeuedFailed = claimed.filter((pid) => existingStatusByPin.get(pid) === 'failed');
      const requeuedCrawled = forceFlag ? claimed.filter((pid) => existingStatusByPin.get(pid) === 'crawled') : [];

      await tx`
        INSERT INTO universal_master_pins (pin_id, first_discovered_pillar, first_discovered_at, last_scraped_at)
        SELECT p.pin_id, 'related', NOW(), NULL
        FROM UNNEST(${claimed}::text[]) AS p(pin_id)
        ORDER BY p.pin_id ASC
        ON CONFLICT (pin_id) DO NOTHING;
      `;
      await tx`
        INSERT INTO campaign_pin_graph_seeds (folder_id, workspace_id, seed_pin_id, source_type, status, created_at)
        SELECT ${fid}, ${wid}, p.pin_id, ${cleanSource}, 'queued', NOW()
        FROM UNNEST(${claimed}::text[]) AS p(pin_id)
        ORDER BY p.pin_id ASC
        ON CONFLICT (folder_id, seed_pin_id) DO UPDATE SET
          status = CASE
            WHEN ${forceFlag}::boolean = TRUE OR campaign_pin_graph_seeds.status IN ('failed', 'queued') THEN 'queued'
            ELSE campaign_pin_graph_seeds.status
          END
        WHERE campaign_pin_graph_seeds.workspace_id = ${wid};
      `;
      return { claimed, newlyInserted, requeuedFailed, requeuedCrawled };
    });

    claimedPinIds = claimOut.claimed;
    newlyInsertedCpgsPinIds = claimOut.newlyInserted;
    requeuedFailedCpgsPinIds = claimOut.requeuedFailed;
    requeuedCrawledCpgsPinIds = claimOut.requeuedCrawled;

    if (claimedPinIds.length === 0) {
      return {
        ok: false,
        status: 409,
        error: 'SEED_LEASE_ACTIVE',
        code: 'SEED_LEASE_ACTIVE',
        message: 'All target seed pin(s) already hold an active Related Pins crawl lease. Pass force_recrawl: true to override.'
      };
    }
  }

  let ghRes;
  try {
    ghRes = await dispatchRelatedCrawlerWorkflow(env, {
      seedPinIds: claimedPinIds,
      leadPinId: claimedPinIds[0],
      maxPages: clampedPages,
      workspaceId: wid,
      folderId: fid,
      forceRecrawl: forceFlag,
      dispatchLeaseToken
    });
  } catch (dispErr) {
    await rollbackClaimedDispatchLease(sql, {
      wid, folderId: fid, claimedPinIds, dispatchLeaseToken,
      newlyInsertedCpgsPinIds, requeuedFailedCpgsPinIds, requeuedCrawledCpgsPinIds
    });
    throw dispErr;
  }

  if (!ghRes?.ok) {
    await rollbackClaimedDispatchLease(sql, {
      wid, folderId: fid, claimedPinIds, dispatchLeaseToken,
      newlyInsertedCpgsPinIds, requeuedFailedCpgsPinIds, requeuedCrawledCpgsPinIds
    });
    return buildDispatchErrorResult(ghRes || {});
  }

  return {
    ok: true,
    dispatched: true,
    mode: 'seed_deep',
    scope: cleanScope,
    workflow: RELATED_CRAWLER_WORKFLOW,
    repo: ghRes.githubRepo,
    workspace_id: wid,
    folder_id: fid,
    seed_pin_ids: claimedPinIds,
    seed_count: claimedPinIds.length,
    skipped_leased_count: Math.max(0, cleanPinIds.length - claimedPinIds.length),
    dispatch_lease_token: dispatchLeaseToken,
    max_pages: clampedPages,
    force_recrawl: forceFlag
  };
}
