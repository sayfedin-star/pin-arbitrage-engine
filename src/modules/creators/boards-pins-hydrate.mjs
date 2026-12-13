/**
 * src/modules/creators/boards-pins-hydrate.mjs
 *
 * Layer 3 helper extracted from `boards-pins-sync.mjs` (`< 485 LOC` discipline):
 * - Rate-limit / 403 classifier (`isRateLimitOrForbidden`)
 * - Placeholder title detector (`isPlaceholderBoardPinTitle`)
 * - Zero-cookie 50-pin `Pidgets` batch hydration (`hydrateDiscoveredBoardPins`)
 *   so newly discovered board pins never sit unhydrated with `NULL` saves and
 *   `"Pin <id>"` placeholder titles (`F-22`/`F-31`).
 */

import { chunkArray } from '../../utils.mjs';
import { isFatalPgSqlError } from '../../db/retry.mjs';
import { liveMasterPinPredicateSql } from '../../lib/live-pin-sql.mjs';
import { fetchPinsBatchFromPidgets } from '../../core/pinterest/index.mjs';
import {
  redactSecrets,
  checkPinterestCircuitBreaker,
  tripPinterestCircuitBreaker
} from '../../http/security-and-response.mjs';
import { decodeStoryPinCreatedAt, qualifyPin } from '../../domain/normalizers.mjs';
import { cleanPinTitleCandidate, extractAuthenticPinTitle } from '../../domain/pin-title-engine.mjs';

const PIDGETS_HYDRATE_BATCH_SIZE = 50;

export async function readHostBreakerSafe(env, host = 'www', label = 'boards-pins-sync') {
  try {
    return await checkPinterestCircuitBreaker(env, host);
  } catch (err) {
    console.warn(`[${label}] Circuit breaker read warning (${host}):`, redactSecrets(err?.message || String(err)));
    return null;
  }
}

export async function tripBreakerSafe(env, reason, ttlSec, host, label = 'boards-pins-sync') {
  try {
    await tripPinterestCircuitBreaker(env, reason, ttlSec, host);
  } catch (err) {
    console.warn(`[${label}] Circuit breaker trip warning (${host}):`, redactSecrets(err?.message || String(err)));
  }
}

export function isRateLimitOrForbidden(status, errorMsg = '') {
  const numericStatus = Number(status || 0);
  if (numericStatus === 429 || numericStatus === 403) return true;
  return /\b(429|403)\b|rate\s*limit|access\s*denied/i.test(String(errorMsg || ''));
}

function pinNeedsPidgetsHydration(pin) {
  if (!pin || typeof pin !== 'object') return false;
  const pid = String(pin.pin_id || pin.id || '').trim();
  if (!/^\d{10,30}$/.test(pid)) return false;
  const rawSaves = pin.save_count ?? pin.saves;
  const hasNumericSaves = rawSaves !== null && rawSaves !== undefined && rawSaves !== '' && Number.isFinite(Number(rawSaves));
  if (!hasNumericSaves) return true;
  const rawRepins = pin.repin_count ?? pin.repins;
  const hasNumericRepins = rawRepins !== null && rawRepins !== undefined && rawRepins !== '' && Number.isFinite(Number(rawRepins));
  if (!hasNumericRepins || pin.has_explicit_repins === false) return true;
  if (pin.is_hydrated === false) return true;
  if (!cleanPinTitleCandidate(pin.title, { pinId: pid })) return true;
  return false;
}

/**
 * Hydrates newly discovered board pins via zero-cookie 50-pin `Pidgets` batches
 * and persists them via `upsertCompetitorPinsFn`, returning the hydrated pins array.
 */
export async function hydrateAndPersistBoardPins(
  sql,
  numericId,
  pins = [],
  {
    resolvedBoardId,
    cleanUsername,
    signal = null,
    runHttp = (fn) => fn(),
    fetchPinsBatchFromPidgetsFn = fetchPinsBatchFromPidgets,
    upsertCompetitorPinsFn
  } = {}
) {
  const hydratedPins = await hydrateDiscoveredBoardPins(pins, {
    signal,
    runHttp,
    fetchPinsBatchFromPidgetsFn
  });
  if (hydratedPins.length > 0 && numericId && typeof upsertCompetitorPinsFn === 'function') {
    await upsertCompetitorPinsFn(sql, numericId, hydratedPins, {
      competitor_id: numericId,
      board_id: resolvedBoardId,
      creator_username: cleanUsername,
      account_username: cleanUsername
    });
  }
  return hydratedPins;
}

/**
 * Hydrates newly discovered board pins via zero-cookie 50-pin `Pidgets` batches
 * before `upsertCompetitorPins`, populating authentic saves, repins, titles,
 * destination URLs, domains, and `is_hydrated: true`.
 */
async function hydrateDiscoveredBoardPins(
  pins = [],
  {
    signal = null,
    runHttp = (fn) => fn(),
    fetchPinsBatchFromPidgetsFn = fetchPinsBatchFromPidgets
  } = {}
) {
  if (!Array.isArray(pins) || pins.length === 0 || signal?.aborted) {
    return Array.isArray(pins) ? pins : [];
  }
  if (typeof fetchPinsBatchFromPidgetsFn !== 'function') return pins;

  const idsToHydrate = Array.from(new Set(
    pins
      .filter(pinNeedsPidgetsHydration)
      .map((p) => String(p.pin_id || p.id || '').trim())
      .filter((pid) => /^\d{10,30}$/.test(pid))
  ));
  if (idsToHydrate.length === 0) return pins;

  const hydratedMap = new Map();
  for (const batchIds of chunkArray(idsToHydrate, PIDGETS_HYDRATE_BATCH_SIZE)) {
    if (signal?.aborted) break;
    try {
      const resMap = await runHttp(() => Promise.resolve(
        fetchPinsBatchFromPidgetsFn(batchIds, signal ? { signal } : {})
      ));
      if (resMap instanceof Map) {
        for (const [k, v] of resMap.entries()) {
          if (v && !v.is_missing && !v.is_transient_error) {
            hydratedMap.set(String(k), v);
          }
        }
      }
    } catch (_) {
      // Best-effort hydration: persist discovered pins even if a Pidgets batch fails transiently
    }
  }

  if (hydratedMap.size === 0) return pins;

  return pins.map((pin) => {
    const pid = String(pin?.pin_id || pin?.id || '').trim();
    const live = hydratedMap.get(pid);
    if (!live) return pin;

    const existingRawSaves = pin.save_count ?? pin.saves;
    const existingSaves = (existingRawSaves !== null && existingRawSaves !== undefined && existingRawSaves !== '' && Number.isFinite(Number(existingRawSaves)))
      ? Math.max(0, Number(existingRawSaves))
      : null;
    const existingRawRepins = pin.repin_count ?? pin.repins;
    const existingRepins = (existingRawRepins !== null && existingRawRepins !== undefined && existingRawRepins !== '' && Number.isFinite(Number(existingRawRepins)))
      ? Math.max(0, Number(existingRawRepins))
      : null;
    const liveSaves = live.save_count ?? live.saves;
    const hasLiveSaves = liveSaves !== null && liveSaves !== undefined && liveSaves !== '' && Number.isFinite(Number(liveSaves)) && Number(liveSaves) >= 0;
    const canApplyLiveSaves = hasLiveSaves
      && !(existingSaves !== null && existingSaves > 0 && (Number(liveSaves) === 0 || Number(liveSaves) < existingSaves * 0.8));
    const liveRepins = live.repin_count ?? live.repins;
    const hasLiveRepins = liveRepins !== null && liveRepins !== undefined && liveRepins !== '' && Number.isFinite(Number(liveRepins)) && Number(liveRepins) >= 0;
    const canApplyLiveRepins = hasLiveRepins
      && !(existingRepins !== null && existingRepins > 0 && Number(liveRepins) === 0);
    const existingTitleInfo = extractAuthenticPinTitle({ ...pin, pin_id: pid });
    const liveTitleInfo = extractAuthenticPinTitle({ ...live, pin_id: pid });
    const resolvedTitle = (liveTitleInfo.title && liveTitleInfo.title_tier > existingTitleInfo.title_tier)
      ? liveTitleInfo.title
      : (existingTitleInfo.title || liveTitleInfo.title || pin.title || '');

    const resolvedStoryId = pin.story_pin_id || live.story_pin_id || null;
    const resolvedCreatedAt = pin.created_at_pinterest || live.created_at_pinterest || live.created_at || (resolvedStoryId ? decodeStoryPinCreatedAt(resolvedStoryId) : null) || null;
    return {
      ...pin,
      story_pin_id: resolvedStoryId,
      title: resolvedTitle,
      title_tier: Math.max(existingTitleInfo.title_tier, liveTitleInfo.title_tier),
      description: pin.description || live.description || '',
      destination_url: pin.destination_url || live.destination_url || live.link || '',
      domain: pin.domain || live.domain || '',
      image_url: pin.image_url || live.image_url || '',
      image_signature: pin.image_signature || live.image_signature || null,
      creator_username: pin.creator_username || live.creator_username || '',
      native_creator: pin.native_creator || live.native_creator || null,
      domain_official_user: pin.domain_official_user || live.domain_official_user || null,
      created_at_pinterest: resolvedCreatedAt,
      ...(canApplyLiveSaves ? { save_count: Number(liveSaves), saves: Number(liveSaves), has_explicit_saves: true } : {}),
      ...(canApplyLiveRepins ? { repin_count: Number(liveRepins), repins: Number(liveRepins), has_explicit_repins: true, _repin_source: 'pidgets' } : {}),
      ...(live.done_count != null && pin.done_count == null ? { done_count: Number(live.done_count) } : {}),
      ...(live.comment_count != null && pin.comment_count == null ? { comment_count: Number(live.comment_count) } : {}),
      is_hydrated: Boolean(pin.is_hydrated || canApplyLiveSaves || (existingSaves !== null && pin.has_explicit_saves !== false && pin.is_hydrated !== false) || live.is_hydrated),
      was_live_scraped: true
    };
  });
}

/**
 * Backfills existing live creator/board pins where `repin_count IS NULL` using free
 * 50-pin zero-cookie batch lookups (`fetchPinsBatchFromPidgets`) so repin totals are
 * never left `NULL` after board or creator hydration.
 */
async function backfillNullRepinCreatorPins(
  sql,
  numericId,
  {
    boardId = null,
    cleanUsername = '',
    limit = 200,
    signal = null,
    runHttp = (fn) => fn(),
    fetchPinsBatchFromPidgetsFn = fetchPinsBatchFromPidgets,
    upsertCompetitorPinsFn = null
  } = {}
) {
  const compId = Number(numericId);
  if (typeof sql !== 'function' || !Number.isInteger(compId) || compId <= 0 || signal?.aborted) {
    return { checked: 0, backfilled: 0 };
  }
  if (typeof fetchPinsBatchFromPidgetsFn !== 'function') return { checked: 0, backfilled: 0 };
  const safeLimit = Math.max(1, Math.min(500, Math.floor(Number(limit) || 200)));
  const cleanBoardId = boardId ? String(boardId).trim() : null;
  const liveUmpSql = liveMasterPinPredicateSql(sql, 'ump');

  let nullRows = [];
  try {
    nullRows = await sql`
      SELECT DISTINCT ON (ump.pin_id)
        ump.pin_id,
        cbp.board_id,
        ump.board_name,
        ump.title,
        ump.description,
        ump.destination_url,
        ump.domain,
        ump.image_url,
        ump.creator_username,
        ump.save_count,
        ump.repin_count,
        ump.comment_count,
        ump.created_at_pinterest,
        ump.is_hydrated
      FROM competitor_board_pins cbp
      JOIN universal_master_pins ump ON ump.pin_id = cbp.pin_id
      WHERE cbp.competitor_id = ${compId}
        AND (${cleanBoardId}::text IS NULL OR cbp.board_id = ${cleanBoardId})
        AND ump.repin_count IS NULL
        AND ump.pin_id ~ '^[0-9]{10,30}$'
        AND ${liveUmpSql}
      ORDER BY ump.pin_id ASC
      LIMIT ${safeLimit};
    `;
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    return { checked: 0, backfilled: 0 };
  }

  const candidates = (Array.isArray(nullRows) ? nullRows : []).filter((r) => /^\d{10,30}$/.test(String(r?.pin_id || '').trim()));
  if (candidates.length === 0) return { checked: 0, backfilled: 0 };

  const hydrated = await hydrateDiscoveredBoardPins(
    candidates.map((r) => ({ ...r, has_explicit_repins: false })),
    { signal, runHttp, fetchPinsBatchFromPidgetsFn }
  );
  const resolved = hydrated.filter((p) => p.repin_count !== null && p.repin_count !== undefined && Number.isFinite(Number(p.repin_count)));
  if (resolved.length > 0 && typeof upsertCompetitorPinsFn === 'function') {
    await upsertCompetitorPinsFn(sql, compId, resolved, {
      competitor_id: compId,
      board_id: cleanBoardId || undefined,
      creator_username: cleanUsername || undefined,
      account_username: cleanUsername || undefined
    });
  }
  return { checked: candidates.length, backfilled: resolved.length };
}

/**
 * Stage 1 board pin harvester: Zero-cookie `Pidgets` board pins + RSS `<pubDate>` +
 * Board Sections `Pidgets` fan-out.
 *
 * Strictly scopes `runHttp` permits around leaf HTTP fetches only — never wraps
 * `hydrateAndPersistBoardPins` inside an outer `runHttp` callback (prevents
 * reentrant non-reentrant `Semaphore` deadlocks when sections >= semaphore limit).
 */
export async function syncBoardPidgetsAndSectionsStage(
  sql,
  {
    numericId,
    cleanUsername,
    board,
    boardId,
    resolvedBoardId,
    boardName,
    boardSlug,
    env = null,
    signal = null,
    rssState = null,
    runHttp = (fn) => fn(),
    fetchBoardPinsPidgetsFn,
    fetchBoardRssPubDatesFn,
    fetchBoardSectionsFn,
    fetchSectionPinsPidgetsFn,
    fetchPinsBatchFromPidgetsFn,
    upsertCompetitorPinsFn
  }
) {
  let totalFetched = 0;
  let allQualifiedCount = 0;
  let rateLimited = false;
  let rateLimitedHost = null;
  let stoppedReason = null;
  let truncatedByBudget = false;
  let rssDegraded = Boolean(rssState?.disabled);
  let pubDatesMap = new Map();

  let shouldFetchRss = !rssDegraded;
  if (shouldFetchRss) {
    const wwwCb = await readHostBreakerSafe(env, 'www', 'syncBoardPidgetsAndSectionsStage');
    if (wwwCb?.active) {
      shouldFetchRss = false;
      rssDegraded = true;
      if (rssState) rssState.disabled = true;
    }
  }

  const [pidgetsRes, rssRes] = await Promise.all([
    runHttp(() => Promise.resolve(fetchBoardPinsPidgetsFn(cleanUsername, boardSlug, { signal }))).catch(() => ({ ok: false, pins: [] })),
    shouldFetchRss
      ? runHttp(() => Promise.resolve(fetchBoardRssPubDatesFn(cleanUsername, boardSlug, { signal }))).catch(() => ({ ok: false, pubDatesByPinId: new Map() }))
      : Promise.resolve({ ok: false, skipped: true, pubDatesByPinId: new Map() })
  ]);

  const rssRateLimited = shouldFetchRss && isRateLimitOrForbidden(rssRes?.status, rssRes?.error);
  const pidgetsRateLimited = isRateLimitOrForbidden(pidgetsRes?.status, pidgetsRes?.error);

  // Isolate www RSS 429/403: trip ONLY 'www' breaker, disable RSS for remainder of sweep,
  // keep pubDatesMap empty, and continue hydrating/persisting succeeded widgets Pidgets pins!
  if (rssRateLimited) {
    rssDegraded = true;
    if (rssState) rssState.disabled = true;
    const safeRssErr = redactSecrets(rssRes?.error || `HTTP ${rssRes?.status || 429} in board RSS`);
    await tripBreakerSafe(env, `HTTP ${rssRes?.status || '429/403'} in board RSS (@${cleanUsername}): ${safeRssErr}`, 900, 'www', 'syncBoardPidgetsAndSectionsStage');
  }

  if (pidgetsRateLimited) {
    const safePidErr = redactSecrets(pidgetsRes?.error || `HTTP ${pidgetsRes?.status || 429} in board Pidgets`);
    await tripBreakerSafe(env, `HTTP ${pidgetsRes?.status || '429/403'} in board Pidgets (@${cleanUsername}): ${safePidErr}`, 900, 'pidgets', 'syncBoardPidgetsAndSectionsStage');
    return {
      earlyReturn: {
        ok: false, board_id: resolvedBoardId, board_name: boardName,
        pages_crawled: 0, total_fetched: totalFetched, crawled: totalFetched,
        qualified: allQualifiedCount, inserted: allQualifiedCount,
        error: safePidErr, status: pidgetsRes?.status || 429, rate_limited: true,
        rate_limited_host: 'pidgets',
        stopped_reason: 'rate_limited', truncated_by_budget: true, board_stats: null
      }
    };
  }
  if (!rssRateLimited && rssRes?.pubDatesByPinId instanceof Map) pubDatesMap = rssRes.pubDatesByPinId;

  const pidgetsPins = Array.isArray(pidgetsRes?.pins) ? pidgetsRes.pins : [];
  const enrichedPidgetsPins = pidgetsPins.map((p, idx) => {
    const pid = String(p?.pin_id || p?.id || '').trim();
    return {
      ...p,
      competitor_id: numericId,
      board_id: p.board_id || resolvedBoardId,
      board_name: boardName,
      created_at_pinterest: p.created_at_pinterest || pubDatesMap.get(pid) || null,
      rank_position: p.rank_position ?? (idx + 1)
    };
  });

  if (enrichedPidgetsPins.length > 0 && numericId) {
    const hydratedPidgetsPins = await hydrateAndPersistBoardPins(sql, numericId, enrichedPidgetsPins, {
      resolvedBoardId, cleanUsername, signal, runHttp, fetchPinsBatchFromPidgetsFn, upsertCompetitorPinsFn
    });
    totalFetched += hydratedPidgetsPins.length;
    for (const p of hydratedPidgetsPins) {
      const qRes = qualifyPin(p);
      if (typeof qRes === 'boolean' ? qRes : Boolean(qRes?.qualified)) allQualifiedCount++;
    }
  }

  const sectionCount = Number(board?.section_count ?? board?.metadata?.section_count ?? 0);
  if (sectionCount > 0 && boardId && !boardId.startsWith('cb-') && !signal?.aborted) {
    const wwwCbSec = rssDegraded ? { active: true } : await readHostBreakerSafe(env, 'www', 'syncBoardPidgetsAndSectionsStage');
    if (!wwwCbSec?.active) {
      try {
        const secRes = await runHttp(() => fetchBoardSectionsFn(boardId, cleanUsername, boardSlug, { signal }));
        if (isRateLimitOrForbidden(secRes?.status, secRes?.error)) {
          rssDegraded = true;
          if (rssState) rssState.disabled = true;
          const safeErr = redactSecrets(secRes?.error || `HTTP ${secRes?.status || 429} in BoardSectionsResource`);
          await tripBreakerSafe(env, `HTTP ${secRes?.status || '429/403'} in BoardSectionsResource (@${cleanUsername}): ${safeErr}`, 900, 'www', 'syncBoardPidgetsAndSectionsStage');
        } else {
          const sections = Array.isArray(secRes?.sections) ? secRes.sections : [];
          await Promise.all(sections.map(async (sec) => {
            const secId = String(sec?.id || sec?.section_id || '').trim();
            if (!secId || signal?.aborted || rateLimited) return;
            const spRes = await runHttp(() => Promise.resolve(
              fetchSectionPinsPidgetsFn(secId, { signal })
            )).catch(() => ({ ok: false, pins: [] }));
            if (isRateLimitOrForbidden(spRes?.status, spRes?.error)) {
              const alreadyRateLimited = rateLimited;
              rateLimited = true;
              rateLimitedHost = 'pidgets';
              stoppedReason = 'rate_limited';
              truncatedByBudget = true;
              if (!alreadyRateLimited) {
                const safeSpErr = redactSecrets(spRes?.error || `HTTP ${spRes?.status || 429} in Section Pidgets`);
                await tripBreakerSafe(env, `HTTP ${spRes?.status || '429/403'} in Section Pidgets (@${cleanUsername}): ${safeSpErr}`, 900, 'pidgets', 'syncBoardPidgetsAndSectionsStage');
              }
              return;
            }
            const secPins = (Array.isArray(spRes?.pins) ? spRes.pins : []).map((p) => {
              const pid = String(p?.pin_id || p?.id || '').trim();
              return {
                ...p,
                competitor_id: numericId,
                board_id: p.board_id || resolvedBoardId,
                board_name: boardName,
                created_at_pinterest: p.created_at_pinterest || pubDatesMap.get(pid) || null
              };
            });
            if (secPins.length > 0 && numericId) {
              const hydratedSecPins = await hydrateAndPersistBoardPins(sql, numericId, secPins, {
                resolvedBoardId, cleanUsername, signal, runHttp, fetchPinsBatchFromPidgetsFn, upsertCompetitorPinsFn
              });
              totalFetched += hydratedSecPins.length;
              for (const p of hydratedSecPins) {
                const qRes = qualifyPin(p);
                if (typeof qRes === 'boolean' ? qRes : Boolean(qRes?.qualified)) allQualifiedCount++;
              }
            }
          }));
        }
      } catch (_) {}
    }
  }

  if (numericId && !rateLimited && !signal?.aborted) {
    await backfillNullRepinCreatorPins(sql, numericId, {
      boardId: resolvedBoardId,
      cleanUsername,
      signal,
      runHttp,
      fetchPinsBatchFromPidgetsFn,
      upsertCompetitorPinsFn
    });
  }

  return {
    earlyReturn: null,
    totalFetched,
    allQualifiedCount,
    rateLimited,
    rateLimitedHost,
    stoppedReason,
    truncatedByBudget,
    rssDegraded,
    pubDatesMap
  };
}
