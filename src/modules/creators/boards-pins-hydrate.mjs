/**
 * src/modules/creators/boards-pins-hydrate.mjs
 *
 * Layer 3 Stage-1 board pin harvester & Pidgets batch hydration:
 * - Host-isolated rate-limit / 403 classifiers (`www` vs `widgets.pinterest.com`)
 * - Safe per-host circuit breaker readers/trippers (`readHostBreakerSafe`, `tripBreakerSafe`)
 * - Zero-cookie 50-pin `Pidgets` batch hydration + null-repin backfill
 * - Zero-cookie `Pidgets` board pins + RSS `<pubDate>` + Board Sections `Pidgets` fan-out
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

function parseNonNegMetric(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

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

/**
 * Public-widget Pidgets (`widgets.pinterest.com`) rate-limit classifier:
 * returns TRUE strictly for HTTP 429, explicit `rate_limited: true`, or circuit-breaker signals.
 * Isolated HTTP 403 responses on private/widget-restricted boards or sections return FALSE.
 */
export function isPidgetsRateLimited(status, errorMsg = '', explicitRateLimited = false) {
  if (explicitRateLimited === true) return true;
  const numericStatus = Number(status || 0);
  if (numericStatus === 429) return true;
  if (numericStatus === 403) return false;
  return /\b429\b|rate\s*limit|too\s*many\s*requests|circuit\s*breaker/i.test(String(errorMsg || ''));
}

/**
 * Returns TRUE when a public-widget Pidgets board or section endpoint returned an isolated
 * HTTP 403 (private or widget-restricted resource) that should be skipped locally without
 * tripping the global public-widget circuit breaker or marking the crawl rate-limited.
 */
function isPidgetsForbidden(status, errorMsg = '', explicitRateLimited = false) {
  if (isPidgetsRateLimited(status, errorMsg, explicitRateLimited)) return false;
  const numericStatus = Number(status || 0);
  if (numericStatus === 403) return true;
  return /\b403\b|access\s*denied|forbidden/i.test(String(errorMsg || ''));
}

function pinNeedsPidgetsHydration(pin) {
  if (!pin || typeof pin !== 'object') return false;
  const pid = String(pin.pin_id || pin.id || '').trim();
  if (!/^\d{10,30}$/.test(pid)) return false;
  if (parseNonNegMetric(pin.save_count ?? pin.saves) === null) return true;
  if (parseNonNegMetric(pin.repin_count ?? pin.repins) === null || pin.has_explicit_repins === false) return true;
  if (pin.is_hydrated === false) return true;
  return !cleanPinTitleCandidate(pin.title, { pinId: pid });
}

async function hydrateDiscoveredBoardPins(
  pins = [],
  { signal = null, runHttp = (fn) => fn(), fetchPinsBatchFromPidgetsFn = fetchPinsBatchFromPidgets } = {}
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
          if (v && !v.is_missing && !v.is_transient_error) hydratedMap.set(String(k), v);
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

    const existingSaves = parseNonNegMetric(pin.save_count ?? pin.saves);
    const existingRepins = parseNonNegMetric(pin.repin_count ?? pin.repins);
    const liveSaves = parseNonNegMetric(live.save_count ?? live.saves);
    const canApplyLiveSaves = liveSaves !== null
      && !(existingSaves !== null && existingSaves > 0 && (liveSaves === 0 || liveSaves < existingSaves * 0.8));
    const liveRepins = parseNonNegMetric(live.repin_count ?? live.repins);
    const canApplyLiveRepins = liveRepins !== null
      && !(existingRepins !== null && existingRepins > 0 && liveRepins === 0);

    const existingTitleInfo = extractAuthenticPinTitle({ ...pin, pin_id: pid });
    const liveTitleInfo = extractAuthenticPinTitle({ ...live, pin_id: pid });
    const resolvedTitle = (liveTitleInfo.title && liveTitleInfo.title_tier > existingTitleInfo.title_tier)
      ? liveTitleInfo.title
      : (existingTitleInfo.title || liveTitleInfo.title || pin.title || '');
    const resolvedStoryId = pin.story_pin_id || live.story_pin_id || null;
    const resolvedCreatedAt = pin.created_at_pinterest || live.created_at_pinterest || live.created_at
      || (resolvedStoryId ? decodeStoryPinCreatedAt(resolvedStoryId) : null) || null;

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
      ...(canApplyLiveSaves ? { save_count: liveSaves, saves: liveSaves, has_explicit_saves: true } : {}),
      ...(canApplyLiveRepins ? { repin_count: liveRepins, repins: liveRepins, has_explicit_repins: true, _repin_source: 'pidgets' } : {}),
      ...(live.done_count != null && pin.done_count == null ? { done_count: Number(live.done_count) } : {}),
      ...(live.comment_count != null && pin.comment_count == null ? { comment_count: Number(live.comment_count) } : {}),
      is_hydrated: Boolean(pin.is_hydrated || canApplyLiveSaves || (existingSaves !== null && pin.has_explicit_saves !== false && pin.is_hydrated !== false) || live.is_hydrated),
      was_live_scraped: true
    };
  });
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
  const hydratedPins = await hydrateDiscoveredBoardPins(pins, { signal, runHttp, fetchPinsBatchFromPidgetsFn });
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
 * Backfills existing live creator/board pins where `repin_count IS NULL` using free
 * 50-pin zero-cookie batch lookups (`fetchPinsBatchFromPidgets`).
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
        ump.pin_id, cbp.board_id, ump.board_name, ump.title, ump.description,
        ump.destination_url, ump.domain, ump.image_url, ump.creator_username,
        ump.save_count, ump.repin_count, ump.comment_count, ump.created_at_pinterest, ump.is_hydrated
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
  const resolved = hydrated.filter((p) => parseNonNegMetric(p.repin_count) !== null);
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
  let sectionsSkippedForbidden = 0;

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
  const pidgetsRateLimited = isPidgetsRateLimited(pidgetsRes?.status, pidgetsRes?.error, pidgetsRes?.rate_limited);
  const pidgetsForbiddenSkipped = !pidgetsRateLimited && isPidgetsForbidden(pidgetsRes?.status, pidgetsRes?.error, pidgetsRes?.rate_limited);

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
    await tripBreakerSafe(env, `HTTP ${pidgetsRes?.status || 429} in board Pidgets (@${cleanUsername}): ${safePidErr}`, 900, 'pidgets', 'syncBoardPidgetsAndSectionsStage');
    return {
      earlyReturn: {
        ok: false, board_id: resolvedBoardId, board_name: boardName,
        pages_crawled: 0, total_fetched: totalFetched, crawled: totalFetched,
        qualified: allQualifiedCount, inserted: allQualifiedCount,
        error: safePidErr, status: pidgetsRes?.status || 429, rate_limited: true,
        rate_limited_host: 'pidgets', stopped_reason: 'rate_limited', truncated_by_budget: true, board_stats: null
      }
    };
  }
  if (!rssRateLimited && rssRes?.pubDatesByPinId instanceof Map) pubDatesMap = rssRes.pubDatesByPinId;

  const enrichAndPersistStagePins = async (rawPins, { assignRank = false } = {}) => {
    const enriched = (Array.isArray(rawPins) ? rawPins : []).map((p, idx) => {
      const pid = String(p?.pin_id || p?.id || '').trim();
      return {
        ...p,
        competitor_id: numericId,
        board_id: p.board_id || resolvedBoardId,
        board_name: boardName,
        created_at_pinterest: p.created_at_pinterest || pubDatesMap.get(pid) || null,
        ...(assignRank ? { rank_position: p.rank_position ?? (idx + 1) } : {})
      };
    });
    if (enriched.length === 0 || !numericId) return;
    const hydrated = await hydrateAndPersistBoardPins(sql, numericId, enriched, {
      resolvedBoardId, cleanUsername, signal, runHttp, fetchPinsBatchFromPidgetsFn, upsertCompetitorPinsFn
    });
    totalFetched += hydrated.length;
    for (const p of hydrated) {
      const qRes = qualifyPin(p);
      if (typeof qRes === 'boolean' ? qRes : Boolean(qRes?.qualified)) allQualifiedCount++;
    }
  };

  if (!pidgetsForbiddenSkipped) {
    await enrichAndPersistStagePins(pidgetsRes?.pins, { assignRank: true });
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
            const spRes = await runHttp(() => Promise.resolve(fetchSectionPinsPidgetsFn(secId, { signal }))).catch(() => ({ ok: false, pins: [] }));
            if (isPidgetsRateLimited(spRes?.status, spRes?.error, spRes?.rate_limited)) {
              const alreadyRateLimited = rateLimited;
              rateLimited = true;
              rateLimitedHost = 'pidgets';
              stoppedReason = 'rate_limited';
              truncatedByBudget = true;
              if (!alreadyRateLimited) {
                const safeSpErr = redactSecrets(spRes?.error || `HTTP ${spRes?.status || 429} in Section Pidgets`);
                await tripBreakerSafe(env, `HTTP ${spRes?.status || 429} in Section Pidgets (@${cleanUsername}): ${safeSpErr}`, 900, 'pidgets', 'syncBoardPidgetsAndSectionsStage');
              }
              return;
            }
            if (isPidgetsForbidden(spRes?.status, spRes?.error, spRes?.rate_limited)) {
              sectionsSkippedForbidden += 1;
              return;
            }
            await enrichAndPersistStagePins(spRes?.pins);
          }));
        }
      } catch (_) {}
    }
  }

  if (numericId && !rateLimited && !signal?.aborted) {
    await backfillNullRepinCreatorPins(sql, numericId, {
      boardId: resolvedBoardId, cleanUsername, signal, runHttp, fetchPinsBatchFromPidgetsFn, upsertCompetitorPinsFn
    });
  }

  return {
    earlyReturn: null, totalFetched, allQualifiedCount, rateLimited, rateLimitedHost,
    stoppedReason, truncatedByBudget, rssDegraded, pubDatesMap,
    pidgetsForbiddenSkipped, sectionsSkippedForbidden
  };
}
