/**
 * src/modules/creators/creator-harvest-and-archive.mjs
 *
 * Layer 4 — Creator Quick Pulse, Full Catalog Sync & Full Sweep Orchestration.
 * Clean-slate: zero cookies required for catalog/boards, aligned to `idx_ump_creator_clean`.
 */

import { isFatalPgSqlError } from '../../db/retry.mjs';
import { redactSecrets } from '../../http/security-and-response.mjs';
import { redactCreator, redactText } from '../../lib/ci-redaction.mjs';
import { decodeHtmlEntities, normalizePinterestUsername } from '../../domain/normalizers.mjs';
import { syncCompetitorProfile, resolveLocalCompetitorId } from './competitors-crud.mjs';
import { syncCompetitorPins } from './creator-ingest.mjs';
import { syncCompetitorBoards, syncAllCompetitorBoardPins } from './boards-service.mjs';

export {
  getTopDestinationUrls,
  getTopDestinationUrlPins
} from './creator-top-urls.mjs';
export {
  getCompetitorRelatedIntersections
} from './creator-related-and-sweep.mjs';

/**
 * Quick Pulse (~3s): high-speed parallel sync of creator profile & boards metadata.
 */
export async function quickPulseCreator(sql, idOrUsername, cookie = '', options = {}) {
  const rawInput = typeof idOrUsername === 'string'
    ? idOrUsername.replace(/^serp_/i, '').trim()
    : idOrUsername;
  const numericId = await resolveLocalCompetitorId(sql, rawInput, { throwOnError: true });
  let cleanUsername = null;
  if (numericId) {
    const [comp] = await sql`SELECT username FROM competitor_profiles WHERE id = ${numericId};`;
    cleanUsername = comp ? comp.username : null;
  } else {
    cleanUsername = normalizePinterestUsername(rawInput);
  }
  if (!cleanUsername) throw new Error('Valid creator username or ID is required.');

  const effectiveCookie = cookie || '';
  const rawWid = options?.workspaceId ?? options?.workspace_id ?? null;
  const parsedWid = Number.isInteger(Number(rawWid)) && Number(rawWid) > 0 ? Number(rawWid) : null;
  const isPulseOnly = Boolean(options?.pulseOnly === true || options?.sweepMode === 'metrics_only');
  const syncProfileFn = typeof options?.syncCompetitorProfileFn === 'function' ? options.syncCompetitorProfileFn : syncCompetitorProfile;
  const syncBoardsFn = typeof options?.syncCompetitorBoardsFn === 'function' ? options.syncCompetitorBoardsFn : syncCompetitorBoards;

  // Strictly sequential: complete profile sync & immediate (0,0)/(1,1) dead-account pruning
  // BEFORE launching board sync so pruned stubs never trigger wasted HTTP calls or 23503 FK races.
  let activeId = numericId;
  const profileRes = await syncProfileFn(sql, cleanUsername, effectiveCookie, {
    ...(parsedWid !== null ? { workspaceId: parsedWid } : {}),
    pulseOnly: isPulseOnly
  });

  if (profileRes?.pruned || profileRes?.strike_recorded) {
    return {
      ok: true,
      pruned: Boolean(profileRes.pruned),
      deleted: Boolean(profileRes.deleted),
      unlinked_only: Boolean(profileRes.unlinked_only),
      ...(profileRes.strike_recorded ? { strike_recorded: true } : {}),
      ...(profileRes.protected ? { protected: true } : {}),
      username: cleanUsername,
      profile: profileRes
    };
  }

  let boardsRes = null;
  if (!isPulseOnly) {
    activeId = profileRes?.id || activeId || (await resolveLocalCompetitorId(sql, cleanUsername, { throwOnError: true }));
    if (activeId) {
      boardsRes = await syncBoardsFn(sql, activeId, cleanUsername, '').catch((err) => {
        if (isFatalPgSqlError(err)) throw err;
        console.warn(`[quickPulseCreator] Board sync warning for ${redactCreator(cleanUsername, { id: activeId })}:`, redactSecrets(err?.message || String(err)));
        return null;
      });
    }
  }

  const [refreshed] = await sql`
    SELECT id, username, display_name, monthly_reach, profile_views, follower_count, following_count, total_pins, avatar_url, updated_at
    FROM competitor_profiles
    WHERE LOWER(username) = ${cleanUsername.toLowerCase()}
    LIMIT 1;
  `;

  const decodedProfile = refreshed
    ? { ...refreshed, display_name: refreshed.display_name ? decodeHtmlEntities(refreshed.display_name) : refreshed.username }
    : refreshed;

  return {
    ok: true,
    mode: 'quick-pulse',
    creator_id: refreshed?.id || activeId || numericId,
    username: cleanUsername,
    monthly_reach: Number(refreshed?.monthly_reach || 0),
    profile_views: Number(refreshed?.profile_views || 0),
    follower_count: Number(refreshed?.follower_count || 0),
    total_pins: Number(refreshed?.total_pins || 0),
    boards_synced: boardsRes?.synced_boards_count || boardsRes?.synced || 0,
    profile: decodedProfile,
    synced_at: new Date().toISOString()
  };
}

/**
 * Full Creator Catalog Pull (Zero-Cookie):
 * 1. Bounded `Semaphore(8)` board fan-out (Pidgets + RSS + Sections + optional BoardFeed)
 * 2. `/_created/` 250x activity feed merge (full or Incremental 7d Fast-Sync)
 */
export async function syncFullCreatorCatalog(
  sql,
  competitorId,
  username,
  {
    maxPages = 500,
    maxPagesPerBoard = 50,
    maxBoards = 0,
    maxDurationMs = 0,
    signal = null,
    env = null,
    fastJitter = false,
    syncBoardsFirst = true,
    personalBoardsOnly = false,
    incremental = false,
    incrementalDays = 7,
    stopBeforeTimestamp = null
  } = {}
) {
  const cleanUsername = normalizePinterestUsername(username);
  const errors = [];
  const startedAt = Date.now();
  const hasDurationBudget = Number(maxDurationMs) > 0;

  let boardsResult = null;
  try {
    boardsResult = await syncAllCompetitorBoardPins(sql, competitorId, cleanUsername, {
      maxPagesPerBoard,
      maxBoards,
      maxDurationMs,
      signal,
      env,
      mode: incremental ? 'incremental' : 'full',
      syncBoardsFirst,
      personalBoardsOnly
    });
    if (Array.isArray(boardsResult?.errors) && boardsResult.errors.length > 0) {
      errors.push(...boardsResult.errors.map((e) => ({
        ...e,
        message: redactSecrets(e?.message || '')
      })));
    }
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    const safeMsg = redactSecrets(err?.message || String(err));
    console.warn(`[syncFullCreatorCatalog] Board fan-out primary sync failed for ${redactCreator(cleanUsername, { id: competitorId })}:`, redactSecrets(redactText(safeMsg, { handles: [cleanUsername] })));
    errors.push({ stage: 'board_feed_primary', message: safeMsg });
  }

  let createdResult = null;
  const boardStopped = boardsResult?.stopped_reason || null;
  const elapsedMs = Date.now() - startedAt;
  const budgetExhausted = Boolean(
    signal?.aborted ||
    boardStopped === 'rate_limited' ||
    boardStopped === 'circuit_breaker_open' ||
    boardStopped === 'max_duration' ||
    boardStopped === 'aborted' ||
    (hasDurationBudget && elapsedMs >= Number(maxDurationMs))
  );

  if (!budgetExhausted) {
    try {
      createdResult = await syncCompetitorPins(sql, competitorId, cleanUsername, {
        mode: incremental ? 'incremental' : 'full',
        maxPages,
        fastJitter,
        disableEarlyStop: !incremental,
        incremental,
        incrementalDays,
        stopBeforeTimestamp,
        signal
      });
      if (createdResult?.ok === false && createdResult.error) {
        errors.push({ stage: 'created_feed_merge', message: redactSecrets(createdResult.error) });
      } else if (Array.isArray(createdResult?.errors) && createdResult.errors.length > 0) {
        errors.push(...createdResult.errors.map((e) => ({
          ...e,
          message: redactSecrets(e?.message || '')
        })));
      }
    } catch (err) {
      if (isFatalPgSqlError(err)) throw err;
      const safeMsg = redactSecrets(err?.message || String(err));
      console.warn(`[syncFullCreatorCatalog] /_created/ merge failed for ${redactCreator(cleanUsername, { id: competitorId })}:`, redactSecrets(redactText(safeMsg, { handles: [cleanUsername] })));
      errors.push({ stage: 'created_feed_merge', message: safeMsg });
    }
  }

  const boardPinsIngested = Number(boardsResult?.total_pins_ingested || 0);
  const createdPinsIngested = Number(createdResult?.total_fetched || createdResult?.crawled || 0);
  const totalPinsIngested = boardPinsIngested + createdPinsIngested;
  const qualifiedArchived = Number(boardsResult?.qualified || 0) + Number(createdResult?.qualified_archived || createdResult?.qualified || 0);
  const truncatedByBudget = Boolean(boardsResult?.truncated_by_budget || budgetExhausted);
  const stoppedReason = boardStopped || (budgetExhausted ? 'max_duration' : null);

  return {
    ok: Boolean(boardsResult?.ok || createdResult?.ok || totalPinsIngested > 0),
    primary_source: 'zero_cookie_board_fanout',
    competitor_id: boardsResult?.competitor_id ?? competitorId,
    username: cleanUsername,
    boards_synced: Number(boardsResult?.boards_synced || 0),
    boards_found: Number(boardsResult?.boards_found || 0),
    boards_crawled: Number(boardsResult?.boards_crawled || 0),
    board_pins_ingested: boardPinsIngested,
    created_pins_ingested: createdPinsIngested,
    total_pins_ingested: totalPinsIngested,
    stopped_incremental: Boolean(createdResult?.stopped_incremental),
    qualified_archived: qualifiedArchived,
    qualified: qualifiedArchived,
    inserted: totalPinsIngested,
    truncated_by_budget: truncatedByBudget,
    stopped_reason: stoppedReason,
    errors
  };
}

/**
 * Full Sweep runner (zero-cookie): Profile sync (+ 0/0 & 1/1 Ingest Gate) +
 * Incremental 7d `/_created/` Fast-Sync + weekly Board totals/gains refresh.
 */
export async function runFullSweepCreator(
  sql,
  idOrUsername,
  {
    workspaceId = null,
    env = null,
    incrementalDays = 7,
    maxPages = 40,
    maxPagesPerBoard = 10,
    maxBoards = 25,
    maxDurationMs = 90_000,
    signal = null
  } = {}
) {
  const pulse = await quickPulseCreator(sql, idOrUsername, '', {
    ...(workspaceId !== null && workspaceId !== undefined ? { workspaceId } : {})
  });
  if (pulse?.pruned || pulse?.strike_recorded) {
    return {
      ok: true,
      mode: 'full-sweep',
      pruned: Boolean(pulse.pruned),
      deleted: Boolean(pulse.deleted),
      unlinked_only: Boolean(pulse.unlinked_only),
      ...(pulse.strike_recorded ? { strike_recorded: true } : {}),
      ...(pulse.protected ? { protected: true } : {}),
      username: pulse.username,
      profile: pulse.profile
    };
  }
  const catalog = await syncFullCreatorCatalog(sql, pulse.creator_id, pulse.username, {
    maxPages,
    maxPagesPerBoard,
    maxBoards,
    maxDurationMs,
    signal,
    env,
    fastJitter: true,
    syncBoardsFirst: false,
    incremental: true,
    incrementalDays
  });
  return {
    ok: Boolean(catalog?.ok),
    mode: 'full-sweep',
    creator_id: pulse.creator_id,
    username: pulse.username,
    monthly_reach: pulse.monthly_reach,
    profile_views: pulse.profile_views,
    boards_synced: pulse.boards_synced,
    boards_crawled: catalog?.boards_crawled || 0,
    board_pins_ingested: catalog?.board_pins_ingested || 0,
    created_pins_ingested: catalog?.created_pins_ingested || 0,
    total_pins_ingested: catalog?.total_pins_ingested || 0,
    stopped_incremental: Boolean(catalog?.stopped_incremental),
    truncated_by_budget: Boolean(catalog?.truncated_by_budget),
    stopped_reason: catalog?.stopped_reason || null,
    errors: catalog?.errors || [],
    swept_at: new Date().toISOString()
  };
}
