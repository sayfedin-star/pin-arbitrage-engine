/**
 * src/modules/creators/creator-harvest-and-archive.mjs
 *
 * Layer 4 — Creator Quick Pulse, Full Catalog Sync, Full Sweep & Deep Harvest Orchestration.
 * Clean-slate: zero cookies required for catalog/boards, aligned to `idx_ump_creator_clean`.
 */

import { redactSecrets } from '../../http/security-and-response.mjs';
import { redactCreator, redactText } from '../../lib/ci-redaction.mjs';
import { fetchPinFromPinResource, fetchPinsBatchFromPidgets, sleep, randomJitterMs } from '../../core/pinterest/index.mjs';
import { ingestPinsBatch } from '../pins/repository.mjs';
import { sanitizeVisualAnnotations } from '../../domain/pin-intelligence.mjs';
import { decodeHtmlEntities, normalizePinterestUsername } from '../../domain/normalizers.mjs';
import { syncCompetitorProfile, resolveNumericCompetitorId } from './competitors-crud.mjs';
import { syncCompetitorPins } from './creator-ingest.mjs';
import { syncCompetitorBoards, syncAllCompetitorBoardPins } from './boards-service.mjs';

export {
  getTopDestinationUrls,
  getTopDestinationUrlPins
} from './creator-top-urls.mjs';
export {
  getCompetitorRelatedIntersections,
  harvestSinglePinRelatedLive,
  auditSweepCompetitor
} from './creator-related-and-sweep.mjs';

/**
 * Quick Pulse (~3s): high-speed parallel sync of creator profile & boards metadata.
 */
export async function quickPulseCreator(sql, idOrUsername, cookie = '', options = {}) {
  const rawInput = typeof idOrUsername === 'string'
    ? idOrUsername.replace(/^serp_/i, '').trim()
    : idOrUsername;
  const numericId = await resolveNumericCompetitorId(sql, rawInput);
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

  if (profileRes?.pruned) {
    return {
      ok: true,
      pruned: true,
      deleted: true,
      username: cleanUsername,
      profile: profileRes
    };
  }

  let boardsRes = null;
  if (!isPulseOnly) {
    activeId = profileRes?.id || activeId || (await resolveNumericCompetitorId(sql, cleanUsername));
    if (activeId) {
      boardsRes = await syncBoardsFn(sql, activeId, cleanUsername, '').catch((err) => {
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
    const safeMsg = redactSecrets(err.message);
    console.warn(`[syncFullCreatorCatalog] Board fan-out primary sync failed for ${redactCreator(cleanUsername, { id: competitorId })}:`, redactText(safeMsg, { handles: [cleanUsername] }));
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
      const safeMsg = redactSecrets(err.message);
      console.warn(`[syncFullCreatorCatalog] /_created/ merge failed for ${redactCreator(cleanUsername, { id: competitorId })}:`, redactText(safeMsg, { handles: [cleanUsername] }));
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
  if (pulse?.pruned) {
    return {
      ok: true,
      mode: 'full-sweep',
      pruned: true,
      deleted: true,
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

/**
 * Deep Harvest: profile + board sync, complete catalog pull, and Pidgets-first live metric refresh.
 */
export async function deepHarvestCreator(
  sql,
  idOrUsername,
  {
    cookie = '',
    workspaceId = null,
    env = null,
    maxPinRefresh = 20,
    maxPages = 500,
    maxPagesPerBoard = 50,
    maxBoards = 0,
    maxDurationMs = 0,
    signal = null
  } = {}
) {
  const pulse = await quickPulseCreator(sql, idOrUsername, cookie, {
    ...(workspaceId !== null && workspaceId !== undefined ? { workspaceId } : {})
  });
  if (pulse?.pruned) {
    return {
      ok: true,
      mode: 'deep-harvest',
      pruned: true,
      deleted: true,
      username: pulse.username,
      profile: pulse.profile
    };
  }
  const numericId = pulse.creator_id;
  const cleanUsername = pulse.username;

  let catalogSyncRes = null;
  if (numericId) {
    catalogSyncRes = await syncFullCreatorCatalog(sql, numericId, cleanUsername, {
      maxPages, maxPagesPerBoard, maxBoards, maxDurationMs,
      signal, env, fastJitter: true, syncBoardsFirst: false
    });
  }

  let refreshedCount = 0;
  const DEEP_DNA_COOLDOWN_MS = 14 * 86_400_000;
  const skipPinRefresh = catalogSyncRes?.stopped_reason === 'rate_limited' || catalogSyncRes?.stopped_reason === 'circuit_breaker_open';
  const limitPins = Math.max(1, Math.min(Number(maxPinRefresh) || 20, 25));
  const normUser = cleanUsername.toLowerCase();
  const archivedPins = skipPinRefresh ? [] : await sql`
    SELECT pin_id, title, save_count AS saves, repin_count AS repins, comment_count AS comments,
           created_at_pinterest, is_hydrated, visual_annotations, metadata
    FROM universal_master_pins
    WHERE LOWER(TRIM(BOTH FROM REPLACE(COALESCE(creator_username, ''), '@', ''))) = ${normUser}
    ORDER BY save_count DESC NULLS LAST
    LIMIT ${limitPins};
  `;

  if (archivedPins.length > 0 && !signal?.aborted) {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const allPinIds = archivedPins.map((p) => String(p.pin_id));

    let pidgetsMap = new Map();
    try {
      const batchRes = await fetchPinsBatchFromPidgets(allPinIds, { ...(signal ? { signal } : {}) });
      if (batchRes instanceof Map) pidgetsMap = batchRes;
    } catch (err) {
      console.warn(`[deepHarvestCreator] Batch Pidgets pre-pass warning for ${redactCreator(cleanUsername, { id: numericId })}:`, redactSecrets(redactText(err?.message || String(err), { handles: [cleanUsername] })));
    }

    const batchToIngest = [];
    const pinsNeedingDeep = [];
    for (const p of archivedPins) {
      const pid = String(p.pin_id);
      const pidgetsPin = pidgetsMap.get(pid);
      const pidgetsSaves = pidgetsPin ? (pidgetsPin.saves ?? pidgetsPin.save_count) : null;
      const hasPidgetsMetrics = Boolean(
        pidgetsPin && !pidgetsPin.is_missing && !pidgetsPin.is_transient_error &&
        pidgetsPin.has_explicit_saves && pidgetsSaves != null && Number.isFinite(Number(pidgetsSaves)) && Number(pidgetsSaves) >= 0
      );
      const cleanAnns = sanitizeVisualAnnotations(p.visual_annotations, { maxItems: 15 });
      const meta = p.metadata && typeof p.metadata === 'object' ? p.metadata : {};
      const checkedMs = meta.deep_dna_checked_at ? Date.parse(String(meta.deep_dna_checked_at)) : NaN;
      const hasFreshDeepDna = Number.isFinite(checkedMs) && checkedMs > 0 && (nowMs - checkedMs) >= 0 && (nowMs - checkedMs) < DEEP_DNA_COOLDOWN_MS;
      const needsDeepDna = !p.created_at_pinterest || (cleanAnns.length === 0 && !hasFreshDeepDna);

      if (hasPidgetsMetrics && !needsDeepDna) {
        batchToIngest.push({
          ...pidgetsPin, pin_id: pid, competitor_id: numericId || null,
          creator_username: pidgetsPin.creator_username || normUser,
          created_at_pinterest: p.created_at_pinterest, visual_annotations: cleanAnns,
          save_count: Number(pidgetsSaves), has_explicit_saves: true, is_hydrated: true, was_live_scraped: true, metadata: meta
        });
      } else {
        pinsNeedingDeep.push({ p, pid, pidgetsPin, pidgetsSaves, hasPidgetsMetrics, meta });
      }
    }

    if (pinsNeedingDeep.length > 0 && !signal?.aborted) {
      let nextIdx = 0;
      const workers = Array.from({ length: Math.min(4, pinsNeedingDeep.length) }, async () => {
        while (nextIdx < pinsNeedingDeep.length) {
          if (signal?.aborted) break;
          const item = pinsNeedingDeep[nextIdx++];
          if (!item) break;
          const { p, pid, pidgetsPin, pidgetsSaves, hasPidgetsMetrics, meta } = item;
          try {
            const live = await fetchPinFromPinResource(pid, signal ? { signal } : undefined);
            const liveSaves = live?.saves ?? live?.save_count;
            const hasValidLive = Boolean(live && liveSaves != null && Number.isFinite(Number(liveSaves)) && Number(liveSaves) >= 0);
            if (hasValidLive) {
              batchToIngest.push({
                ...live, pin_id: pid, competitor_id: numericId || null,
                creator_username: live.creator_username || normUser,
                save_count: Number(liveSaves), has_explicit_saves: true, is_hydrated: true, was_live_scraped: true,
                metadata: { ...meta, ...(live.metadata && typeof live.metadata === 'object' ? live.metadata : {}), deep_dna_checked_at: nowIso }
              });
            } else if (hasPidgetsMetrics) {
              batchToIngest.push({
                ...pidgetsPin, pin_id: pid, competitor_id: numericId || null,
                creator_username: pidgetsPin.creator_username || normUser,
                created_at_pinterest: p.created_at_pinterest || null,
                save_count: Number(pidgetsSaves), has_explicit_saves: true, is_hydrated: true, was_live_scraped: true,
                metadata: live ? { ...meta, deep_dna_checked_at: nowIso } : meta
              });
            }
          } catch (err) {
            console.warn(`[deepHarvestCreator] PinResource refresh warning for ${pid}:`, redactSecrets(err.message));
          }
          await sleep(randomJitterMs(50, 120));
        }
      });
      await Promise.all(workers);
    }

    if (batchToIngest.length > 0) {
      await ingestPinsBatch(sql, batchToIngest, {
        pillar: 'creator_hub', creator_username: normUser, ...(numericId ? { competitor_id: numericId } : {})
      });
      refreshedCount = batchToIngest.length;
    }
  }

  const qualifiedCount = catalogSyncRes?.qualified_archived ?? catalogSyncRes?.qualified ?? 0;
  return {
    ok: true,
    mode: 'deep-harvest',
    primary_source: 'zero_cookie_board_fanout',
    creator_id: numericId,
    username: cleanUsername,
    monthly_reach: pulse.monthly_reach,
    profile_views: pulse.profile_views,
    follower_count: pulse.follower_count,
    boards_synced: pulse.boards_synced,
    boards_crawled: catalogSyncRes?.boards_crawled || 0,
    board_pins_ingested: catalogSyncRes?.board_pins_ingested || 0,
    created_pins_ingested: catalogSyncRes?.created_pins_ingested || 0,
    total_pins_ingested: catalogSyncRes?.total_pins_ingested || 0,
    new_pins_discovered: catalogSyncRes?.total_pins_ingested || 0,
    qualified_promotions: qualifiedCount,
    promoted_count: qualifiedCount,
    qualified_count: qualifiedCount,
    refreshed_winning_pins: refreshedCount,
    truncated_by_budget: Boolean(catalogSyncRes?.truncated_by_budget),
    stopped_reason: catalogSyncRes?.stopped_reason || null,
    errors: (catalogSyncRes?.errors || []).map((e) => ({ ...e, message: redactSecrets(e?.message || '') })),
    harvested_at: new Date().toISOString()
  };
}
