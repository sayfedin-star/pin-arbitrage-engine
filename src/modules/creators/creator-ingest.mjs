/**
 * src/modules/creators/creator-ingest.mjs
 *
 * Layer 2 — Creator Catalog Ingestion (250x Incremental 7d Fast-Sync) & Fast Refresh Facade.
 * Clean-slate: zero `qualification_rules`, zero `reEvaluate*`, zero cookies on `/_created/`.
 */

import crypto from 'node:crypto';
import { extractCanonicalNumericPinId } from '../../core/pinterest/pin-formatter.mjs';
import { isFatalPgSqlError } from '../../db/retry.mjs';
import { redactSecrets } from '../../http/security-and-response.mjs';
import { redactCreator, redactText } from '../../lib/ci-redaction.mjs';
import { liveMasterPinPredicateSql } from '../../lib/live-pin-sql.mjs';
import { MAX_VISUAL_ANNOTATION_TAGS } from '../../domain/pin-intelligence-titles.mjs';
import {
  fetchUserActivityPinsResource,
  sanitizeDestinationUrl,
  sleep,
  randomJitterMs
} from '../../core/pinterest/index.mjs';
import { ingestPinsBatch as repoIngestPinsBatch } from '../pins/repository.mjs';
import {
  decodeHtmlEntities,
  normalizePinterestUsername,
  isDeadZeroOrOneCreator,
  isPinQualified
} from '../../domain/normalizers.mjs';
import {
  markCompetitorRemoved404,
  pruneDeadZeroOneCreators
} from './competitors-seeds-repo.mjs';

function buildFallbackBoardId(competitorId, boardName) {
  const norm = String(boardName || '').trim().toLowerCase();
  if (!norm) return '';
  const hash = crypto.createHash('md5').update(`${competitorId}:${norm}`).digest('hex').slice(0, 16);
  return `cb-${hash}`;
}

function parseTimestampMs(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  const ms = Date.parse(String(raw));
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Bulk upserts raw pins from Pinterest into 4-table SSOT (universal_master_pins & competitor_board_pins)
 */
export async function upsertCompetitorPins(sql, competitorId, pins, options = {}) {
  if (!competitorId || !Array.isArray(pins) || pins.length === 0) return 0;

  const numericId = Number(competitorId);
  if (!Number.isFinite(numericId) || numericId <= 0) return 0;

  const boardLookupMap = new Map();
  const needsBoardResolution = pins.some(
    (p) => !(p?.board_id || p?.board?.entityId || p?.board?.id || options.board_id) && p?.board_name
  );
  if (needsBoardResolution && typeof sql === 'function') {
    try {
      const boardRows = await sql`
        SELECT board_id, name
        FROM competitor_boards
        WHERE competitor_id = ${numericId};
      `;
      if (Array.isArray(boardRows)) {
        for (const br of boardRows) {
          const normName = decodeHtmlEntities(String(br?.name || '')).trim().toLowerCase();
          const bid = String(br?.board_id || '').trim();
          if (normName && bid && (!boardLookupMap.has(normName) || !bid.startsWith('cb-'))) {
            boardLookupMap.set(normName, bid);
          }
        }
      }
    } catch (boardErr) {
      if (isFatalPgSqlError(boardErr)) throw boardErr;
      console.warn(
        `[upsertCompetitorPins] Board lookup warning (competitor #${numericId}):`,
        redactSecrets(boardErr?.message || String(boardErr))
      );
    }
  }

  const cleanedPins = [];
  for (const p of pins) {
    const pinId = extractCanonicalNumericPinId(p);
    if (!pinId) continue;

    const rawSavesCandidate = p.save_count != null ? Number(p.save_count) : (p.saves != null ? Number(p.saves) : null);
    const rawSaves = rawSavesCandidate !== null && Number.isFinite(rawSavesCandidate) ? rawSavesCandidate : null;
    const hasExplicitSaves = p.has_explicit_saves !== undefined
      ? Boolean(p.has_explicit_saves)
      : (rawSaves !== null && rawSaves >= 0);
    const rawRepinsCandidate = p.repin_count != null ? Number(p.repin_count) : (p.repins != null ? Number(p.repins) : null);
    const rawRepins = rawRepinsCandidate !== null && Number.isFinite(rawRepinsCandidate) ? rawRepinsCandidate : null;
    const hasExplicitRepins = p.has_explicit_repins !== undefined
      ? Boolean(p.has_explicit_repins)
      : (rawRepins !== null && rawRepins >= 0);

    const boardName = decodeHtmlEntities(String(p.board_name || p.board?.name || '')).trim();
    const normBoardName = boardName.toLowerCase();
    const explicitBoardId = String(p.board_id || p.board?.entityId || p.board?.id || options.board_id || '').trim();
    const resolvedBoardId = explicitBoardId
      || (normBoardName ? (boardLookupMap.get(normBoardName) || buildFallbackBoardId(numericId, boardName)) : '');

    cleanedPins.push({
      ...p,
      pin_id: pinId,
      competitor_id: numericId,
      creator_username: p.is_repin === true
        ? (p.origin_creator_username || p.creator_username || null)
        : (p.creator_username || options.creator_username || p.account_username || options.account_username || null),
      account_username: p.account_username || options.account_username || p.creator_username || options.creator_username || null,
      title: decodeHtmlEntities(p.title || ''),
      description: decodeHtmlEntities(p.description || ''),
      alt_text: p.alt_text ? decodeHtmlEntities(p.alt_text) : (p.alt_text ?? ''),
      link_domain: p.domain || p.link_domain || '',
      destination_url: sanitizeDestinationUrl(p.destination_url || p.link || '') || '',
      board_id: resolvedBoardId,
      board_name: boardName,
      board_slug: boardName.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, ''),
      image_url: p.image_url || '',
      dominant_color: p.dominant_color || null,
      image_signature: p.image_signature || null,
      visual_annotations: Array.isArray(p.visual_annotations) ? p.visual_annotations.slice(0, MAX_VISUAL_ANNOTATION_TAGS) : (p.visual_annotations || null),
      canonical_pin_id: p.canonical_pin_id || null,
      save_count: rawSaves,
      repin_count: rawRepins,
      comment_count: p.comment_count != null ? Number(p.comment_count) : (p.comments != null ? Number(p.comments) : null),
      has_explicit_saves: hasExplicitSaves,
      has_explicit_repins: hasExplicitRepins,
      was_live_scraped: p.was_live_scraped !== undefined
        ? Boolean(p.was_live_scraped)
        : (p.from_hydration_cache !== true && p.scrape_failed !== true && hasExplicitSaves),
      is_product: Boolean(p.is_product),
      created_at_pinterest: (p.created_at_pinterest && !isNaN(new Date(p.created_at_pinterest).getTime())) ? new Date(p.created_at_pinterest).toISOString() : null
    });
  }

  if (cleanedPins.length === 0) return 0;

  const res = await repoIngestPinsBatch(sql, cleanedPins, {
    competitor_id: numericId,
    board_id: options.board_id || null,
    pillar: 'creator',
    ...options
  });
  return (res.inserted || 0) + (res.updated || 0) || cleanedPins.length;
}

async function handleDeadZeroOrOneInPinSync(sql, profile, cleanUsername, reach, views, parsedWid) {
  if (!profile?.id) {
    return {
      ok: true, pruned: true, deleted: true, unlinked_only: false, protected: false, username: cleanUsername,
      monthly_reach: reach, profile_views: views, reason: 'DEAD_ZERO_OR_ONE_CREATOR'
    };
  }
  const pruneRes = await pruneDeadZeroOneCreators(sql, {
    competitorIds: [profile.id],
    includeUnsynced: true,
    confirmedDead: true,
    deadReason: 'inactive',
    ...(parsedWid !== null ? { workspaceId: parsedWid } : {})
  });
  const wasPurged = Number(pruneRes?.deleted_count || 0) > 0;
  const wasUnlinkedOnly = !wasPurged && Number(pruneRes?.unlinked_count || 0) > 0;
  const wasPruned = wasPurged || wasUnlinkedOnly;
  return {
    ok: true,
    pruned: wasPruned,
    deleted: wasPurged,
    unlinked_only: wasUnlinkedOnly,
    protected: Array.isArray(pruneRes?.protected_ids) && pruneRes.protected_ids.length > 0,
    username: cleanUsername,
    monthly_reach: reach,
    profile_views: views,
    reason: 'DEAD_ZERO_OR_ONE_CREATOR'
  };
}

/**
 * Harvest created pins for a creator via zero-cookie `UserActivityPinsResource` (`page_size: 250`)
 * with Incremental 7d Fast-Sync early stopping when hitting already-stored pins older than `stopBeforeTimestamp`.
 */
export async function syncCompetitorPins(
  sql,
  competitorId,
  username,
  {
    mode = 'daily',
    maxPages = null,
    fastJitter = false,
    disableEarlyStop = false,
    incremental = false,
    incrementalDays = 7,
    stopBeforeTimestamp = null,
    knownPinIds = null,
    profileTelemetry = null,
    workspaceId = null,
    workspace_id = null,
    signal = null,
    fetchActivityPinsFn = fetchUserActivityPinsResource
  } = {}
) {
  const rawSyncWid = workspaceId ?? workspace_id ?? null;
  const parsedSyncWid = Number.isInteger(Number(rawSyncWid)) && Number(rawSyncWid) > 0 ? Number(rawSyncWid) : null;
  let cleanUsername = normalizePinterestUsername(username);
  const rawCompIdStr = String(competitorId ?? '').trim().replace(/^serp_/i, '');
  let numericId = /^\d+$/.test(rawCompIdStr) ? parseInt(rawCompIdStr, 10) : NaN;

  if (cleanUsername) {
    const [c] = await sql`SELECT id, username FROM competitor_profiles WHERE LOWER(username) = ${cleanUsername} LIMIT 1;`;
    if (c?.id) { numericId = c.id; cleanUsername = c.username; }
  } else if (!cleanUsername && !isNaN(numericId)) {
    const [c] = await sql`SELECT id, username FROM competitor_profiles WHERE id = ${numericId} LIMIT 1;`;
    if (c?.username) cleanUsername = c.username;
  }

  if (!cleanUsername) throw new Error('Username is required');

  const safeId = isNaN(numericId) ? -1 : numericId;
  const [profile] = await sql`
    SELECT id, username, monthly_reach, profile_views, last_synced_at, profile_status, activity_status, metadata
    FROM competitor_profiles
    WHERE id = ${safeId} OR LOWER(username) = ${cleanUsername}
    LIMIT 1;
  `;

  const profileStatusCol = String(profile?.profile_status || '').trim().toLowerCase();
  const profileStatus = String(profile?.metadata?.profile_status || '').trim().toLowerCase();
  if (profile?.id && profileStatusCol === 'personal') {
    return { ok: false, is_personal_account: true, profile_status: 'personal', username: cleanUsername, pages_crawled: 0, total_fetched: 0, reason: 'PERSONAL_ACCOUNT_NOT_ELIGIBLE' };
  }
  if (
    profile?.id &&
    (
      profileStatusCol === 'removed_404' ||
      String(profile?.activity_status || '').trim().toLowerCase() === 'removed_404' ||
      profileStatus === 'removed_404' ||
      profileStatus === 'not_found' ||
      profileStatus === 'gone'
    )
  ) {
    return {
      ok: true,
      pruned: false,
      deleted: false,
      unlinked_only: false,
      tombstoned: true,
      is_removed_404: true,
      username: cleanUsername,
      pages_crawled: 0,
      total_fetched: 0,
      reason: 'REMOVED_404_TOMBSTONE'
    };
  }

  if (
    profileTelemetry &&
    isDeadZeroOrOneCreator({
      monthly_reach: profileTelemetry.monthly_reach ?? 0,
      profile_views: profileTelemetry.profile_views ?? 0,
      is_synced: true
    })
  ) {
    return await handleDeadZeroOrOneInPinSync(
      sql,
      profile,
      cleanUsername,
      Number(profileTelemetry.monthly_reach ?? 0),
      Number(profileTelemetry.profile_views ?? 0),
      parsedSyncWid
    );
  }
  if (
    profile?.id &&
    profile.last_synced_at &&
    isDeadZeroOrOneCreator({ monthly_reach: profile.monthly_reach, profile_views: profile.profile_views, is_synced: true })
  ) {
    return await handleDeadZeroOrOneInPinSync(
      sql,
      profile,
      cleanUsername,
      Number(profile.monthly_reach || 0),
      Number(profile.profile_views || 0),
      parsedSyncWid
    );
  }

  const shouldUseIncremental = Boolean(incremental || mode === 'incremental' || stopBeforeTimestamp !== null);
  const cutoffMs = shouldUseIncremental
    ? (parseTimestampMs(stopBeforeTimestamp) ?? (Date.now() - Math.max(1, Number(incrementalDays) || 7) * 86_400_000))
    : null;

  let knownSet = null;
  if (shouldUseIncremental) {
    if (knownPinIds instanceof Set) {
      knownSet = knownPinIds;
    } else if (Array.isArray(knownPinIds)) {
      knownSet = new Set(knownPinIds.map((id) => String(id).trim()).filter(Boolean));
    } else if (numericId && !isNaN(numericId)) {
      try {
        const existingRows = await sql`
          SELECT DISTINCT pin_id
          FROM (
            SELECT cbp.pin_id
            FROM competitor_board_pins cbp
            WHERE cbp.competitor_id = ${numericId}
            UNION ALL
            SELECT ump.pin_id
            FROM universal_master_pins ump
            WHERE LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) = ${cleanUsername.toLowerCase()}
          ) existing_pins;
        `;
        knownSet = new Set((existingRows || []).map((r) => String(r.pin_id || '').trim()).filter(Boolean));
      } catch (knownErr) {
        if (isFatalPgSqlError(knownErr)) throw knownErr;
        console.warn(
          `[syncCompetitorPins] Known-pin preload warning (${redactCreator(cleanUsername, { id: numericId })}):`,
          redactSecrets(knownErr?.message || String(knownErr))
        );
        knownSet = new Set();
      }
    }
  }

  const numMaxPages = (maxPages !== null && maxPages !== undefined && !isNaN(Number(maxPages)) && Number(maxPages) > 0)
    ? Number(maxPages)
    : null;
  let pageLimit = disableEarlyStop ? (numMaxPages ? Math.min(numMaxPages, 2000) : 500) : 3;
  if (mode === 'all' || mode === 'full' || mode === 'deep' || mode === 'discovery') {
    pageLimit = numMaxPages ? Math.min(numMaxPages, 2000) : 500;
  } else if (mode === 'incremental') {
    pageLimit = numMaxPages ? Math.min(numMaxPages, 200) : 40;
  } else if (numMaxPages) {
    pageLimit = Math.min(Math.max(1, numMaxPages), 40);
  }

  let currentBookmark = null;
  let lastSeenBookmark = null;
  let totalFetched = 0;
  let allQualifiedCount = 0;
  let pagesCrawled = 0;
  let stoppedIncremental = false;
  const errors = [];

  for (let page = 1; page <= pageLimit; page++) {
    if (signal?.aborted) break;
    pagesCrawled++;
    const res = await fetchActivityPinsFn(cleanUsername, currentBookmark, '', {
      pageSize: 250,
      maxPages: 1,
      ...(cutoffMs !== null ? { stopBeforeTimestamp: cutoffMs } : {}),
      ...(knownSet ? { knownPinIds: knownSet } : {}),
      ...(signal ? { signal } : {})
    });
    if (!res.ok) {
      const rawStatus = Number(res.httpStatus ?? res.status ?? 0);
      if (page === 1 && profile?.id && (res.notFound === true || rawStatus === 404 || rawStatus === 410)) {
        const httpStatus = rawStatus === 410 ? 410 : 404;
        const tomb = await markCompetitorRemoved404(sql, { competitorIds: [profile.id], httpStatus });
        return {
          ok: true,
          pruned: false,
          deleted: false,
          unlinked_only: false,
          tombstoned: true,
          is_removed_404: true,
          http_status: httpStatus,
          removed_at: tomb?.tombstoned_rows?.[0]?.removed_at || null,
          username: cleanUsername,
          pages_crawled: 0,
          total_fetched: 0,
          reason: 'REMOVED_404_TOMBSTONE'
        };
      }
      const errMsg = redactSecrets(String(res.error || `Pinterest API returned error ${res.status}`));
      errors.push({ stage: 'created_feed', page, message: errMsg });
      if (page === 1) return { ok: false, error: errMsg, errors };
      console.warn(`[syncCompetitorPins] ${redactCreator(cleanUsername, { id: numericId })} stopped on page ${page}: ${redactSecrets(redactText(errMsg, { handles: [cleanUsername] }))}`);
      break;
    }

    const pins = res.pins || [];
    totalFetched += pins.length;

    if (pins.length > 0 && numericId) {
      await upsertCompetitorPins(sql, numericId, pins, {
        competitor_id: numericId,
        creator_username: cleanUsername,
        account_username: cleanUsername
      });
    }

    if (pins.length > 0 && mode !== 'discovery') {
      for (const p of pins) {
        if (isPinQualified(p)) allQualifiedCount++;
      }
    }

    if (res.stopped_incremental === true) {
      stoppedIncremental = true;
      break;
    }

    if (shouldUseIncremental && pins.length > 0 && cutoffMs !== null && knownSet && knownSet.size > 0) {
      let knownAndOldCount = 0;
      for (const p of pins) {
        const pid = extractCanonicalNumericPinId(p);
        const ts = parseTimestampMs(p?.created_at_pinterest || p?.created_at);
        if (pid && knownSet.has(pid) && ts !== null && ts < cutoffMs) knownAndOldCount++;
      }
      if (knownAndOldCount === pins.length) {
        stoppedIncremental = true;
        break;
      }
    }

    currentBookmark = res.nextBookmark;
    if (!currentBookmark || currentBookmark === '-end-' || currentBookmark === lastSeenBookmark) break;
    lastSeenBookmark = currentBookmark;

    if (page < pageLimit) {
      const delay = (mode === 'discovery' || mode === 'incremental' || fastJitter === true)
        ? randomJitterMs(200, 400)
        : randomJitterMs(1000, 1800);
      await sleep(delay);
    }
  }

  if (numericId && cleanUsername) {
    try {
      await sql`
        INSERT INTO competitor_boards (competitor_id, board_id, name, url, pin_count, follower_count, last_pinned_at, board_created_at, created_at, updated_at)
        SELECT
          ${numericId},
          'cb-' || substr(md5(${String(numericId)} || ':' || lower(trim(cp.board_name))), 1, 16),
          trim(cp.board_name),
          'https://www.pinterest.com/' || ${cleanUsername} || '/' || lower(regexp_replace(trim(cp.board_name), '[^a-zA-Z0-9]+', '-', 'g')) || '/',
          count(*)::int,
          0::int,
          max(cp.created_at_pinterest),
          min(cp.created_at_pinterest),
          COALESCE(min(cp.created_at_pinterest), NOW()),
          NOW()
        FROM competitor_board_pins cbp
        JOIN universal_master_pins cp ON cp.pin_id = cbp.pin_id
        WHERE cbp.competitor_id = ${numericId}
          AND ${liveMasterPinPredicateSql(sql, 'cp')}
          AND cp.board_name IS NOT NULL
          AND trim(cp.board_name) <> ''
          AND NOT EXISTS (
            SELECT 1 FROM competitor_boards cb
            WHERE cb.competitor_id = ${numericId}
              AND lower(trim(cb.name)) = lower(trim(cp.board_name))
          )
        GROUP BY trim(cp.board_name)
        ON CONFLICT (competitor_id, board_id) DO NOTHING;
      `;
    } catch (err) {
      if (isFatalPgSqlError(err)) throw err;
      errors.push({ stage: 'board_backfill', message: redactSecrets(err?.message || String(err)) });
    }
  }

  const harvestMeta = {
    last_sync_mode: mode,
    pages_crawled: pagesCrawled,
    stopped_incremental: stoppedIncremental,
    total_fetched: totalFetched,
    qualified_archived: allQualifiedCount,
    synced_at: new Date().toISOString()
  };

  await sql`
    UPDATE competitor_profiles
    SET last_synced_at = NOW(),
        updated_at = NOW()
    WHERE LOWER(username) = ${cleanUsername} OR id = ${isNaN(numericId) ? -1 : numericId};
  `;

  return {
    ok: true,
    mode,
    pages_crawled: pagesCrawled,
    pages_fetched: pagesCrawled,
    stopped_incremental: stoppedIncremental,
    total_fetched: totalFetched,
    crawled: totalFetched,
    qualified: allQualifiedCount,
    inserted: allQualifiedCount,
    qualified_archived: allQualifiedCount,
    errors,
    metadata: harvestMeta
  };
}
