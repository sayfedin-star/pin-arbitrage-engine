/**
 * src/modules/creators/creator-ingest.mjs
 *
 * Layer 2 — Creator Catalog Ingestion (250x Incremental 7d Fast-Sync) & Fast Refresh Facade.
 * Clean-slate: zero `qualification_rules`, zero `reEvaluate*`, zero cookies on `/_created/`.
 */

import { extractCanonicalNumericPinId } from '../../core/pinterest/pin-formatter.mjs';
import { isFatalPgSqlError } from '../../db/retry.mjs';
import { redactSecrets } from '../../http/security-and-response.mjs';
import { redactCreator, redactText } from '../../lib/ci-redaction.mjs';
import { liveMasterPinPredicateSql } from '../../lib/live-pin-sql.mjs';
import {
  fetchUserActivityPinsResource,
  sleep,
  randomJitterMs
} from '../../core/pinterest/index.mjs';
import {
  normalizePinterestUsername,
  isDeadZeroOrOneCreator,
  isPinQualified
} from '../../domain/normalizers.mjs';
import { markCompetitorRemoved404 } from './competitors-seeds-repo.mjs';
import {
  parseTimestampMs,
  upsertCompetitorPins,
  handleDeadZeroOrOneInPinSync
} from './creator-pins-upsert.mjs';

export { upsertCompetitorPins };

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
    const [c] = await sql`SELECT id, username FROM competitor_profiles WHERE username = ${cleanUsername} LIMIT 1;`;
    if (c?.id) { numericId = c.id; cleanUsername = c.username; }
  } else if (!cleanUsername && !isNaN(numericId)) {
    const [c] = await sql`SELECT id, username FROM competitor_profiles WHERE id = ${numericId} LIMIT 1;`;
    if (c?.username) cleanUsername = c.username;
  }

  if (!cleanUsername) throw new Error('Username is required');

  const safeId = isNaN(numericId) ? -1 : numericId;
  const [profile] = await sql`
    SELECT id, username, monthly_reach, profile_views, last_synced_at, profile_status, deleted_at
    FROM competitor_profiles
    WHERE id = ${safeId} OR username = ${cleanUsername}
    LIMIT 1;
  `;

  const profileStatusCol = String(profile?.profile_status || '').trim().toLowerCase();
  if (profile?.id && profileStatusCol === 'personal') {
    return { ok: false, is_personal_account: true, profile_status: 'personal', username: cleanUsername, pages_crawled: 0, total_fetched: 0, reason: 'PERSONAL_ACCOUNT_NOT_ELIGIBLE' };
  }
  if (profile?.id && profileStatusCol === 'removed_404') {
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
        if (Number(tomb?.tombstoned_count || 0) === 0) {
          return {
            ok: true,
            pruned: false,
            deleted: false,
            unlinked_only: false,
            tombstoned: false,
            is_removed_404: false,
            strike_recorded: (tomb?.strike_recorded_ids?.length || 0) > 0,
            same_day_skipped: (tomb?.same_day_skipped_ids?.length || 0) > 0,
            profile_status: 'active',
            status: httpStatus,
            http_status: httpStatus,
            username: cleanUsername,
            pages_crawled: 0,
            total_fetched: 0,
            reason: 'DEAD_STRIKE_RECORDED'
          };
        }
        return {
          ok: true,
          pruned: false,
          deleted: false,
          unlinked_only: false,
          tombstoned: true,
          is_removed_404: true,
          profile_status: 'removed_404',
          status: httpStatus,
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
          LEFT(trim(cp.board_name), 255),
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
              AND lower(trim(cb.name)) = lower(LEFT(trim(cp.board_name), 255))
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
    WHERE username = ${cleanUsername} OR id = ${isNaN(numericId) ? -1 : numericId};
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
