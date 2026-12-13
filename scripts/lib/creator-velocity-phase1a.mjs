/**
 * scripts/lib/creator-velocity-phase1a.mjs
 *
 * Phase 1A: Daily lightweight zero-cookie `UserResource/get` pulse + immediate
 * zero-tolerance `(0, 0)` & `(1, 1)` dead-account purge in the same pass.
 */

import { jsonbParam } from '../../src/db/client.mjs';
import {
  normalizePinterestUsername,
  isDeadZeroOrOneCreator
} from '../../src/domain/normalizers.mjs';
import { sanitizeDestinationUrl } from '../../src/domain/wire-sanitizer.mjs';
import {
  markCompetitorRemoved404,
  pruneDeadZeroOneCreators
} from '../../src/modules/creators/competitors-crud.mjs';
import { syncCompetitorBoardsMetadata } from '../../src/modules/creators/boards-metadata-sync.mjs';
import {
  PINTEREST_CEILING_VALUE,
  normalizeCeilingMetric,
  sanitizeCeilingDelta,
  randomJitterMs,
  sleep,
  fetchUserResource
} from '../../src/core/pinterest/index.mjs';
import { Semaphore } from '../../src/utils.mjs';
import { redactSecrets } from '../../src/http/security-and-response.mjs';
import { flushCreatorProfilesChunk } from './creator-velocity-context.mjs';
import { syncPhase1ABoardsMetadataPass } from './creator-velocity-board-gate.mjs';
import { redactCreator } from '../../src/lib/ci-redaction.mjs';

/**
 * Delegates dead `(0, 0)` / `(1, 1)` / `404` creator candidates to the single-strike
 * `pruneDeadZeroOneCreators` gate (protecting ONLY explicit user-watchlisted creators).
 */
export async function purgeDeadCreatorsImmediate(
  targetSql,
  deadEntries = [],
  { pruneDeadZeroOneCreatorsFn = pruneDeadZeroOneCreators, deadReason = 'inactive' } = {}
) {
  const emptyRes = {
    deleted_count: 0, deleted_ids: [], deleted_usernames: [],
    deleted_watchlist_count: 0, protected_ids: [],
    tombstoned_count: 0, tombstoned_ids: []
  };
  if (!targetSql || !Array.isArray(deadEntries) || deadEntries.length === 0) return emptyRes;

  const inactiveIds = new Set();
  const tombstoneEntries = [];
  for (const item of deadEntries) {
    const id = Number(typeof item === 'object' && item !== null ? item.id : item);
    if (!Number.isInteger(id) || id <= 0) continue;
    const rawReason = String((typeof item === 'object' && item !== null && item.deadReason) ? item.deadReason : deadReason).trim().toLowerCase();
    if (rawReason === 'not_found' || rawReason === 'gone' || rawReason === 'removed_404') {
      const httpStatus = (Number(item?.httpStatus ?? item?.status) === 410 || rawReason === 'gone') ? 410 : 404;
      tombstoneEntries.push({ id, httpStatus });
    } else {
      inactiveIds.add(id);
    }
  }

  const deletedIdsSet = new Set();
  const deletedUsernamesSet = new Set();
  const protectedIdsSet = new Set();
  const tombstonedIdsSet = new Set();
  let deletedWatchlistCount = 0;

  try {
    if (tombstoneEntries.length > 0) {
      const tombRes = await markCompetitorRemoved404(targetSql, { entries: tombstoneEntries });
      for (const tid of (tombRes?.tombstoned_ids || [])) {
        const n = Number(tid);
        if (Number.isInteger(n) && n > 0) {
          tombstonedIdsSet.add(n);
          protectedIdsSet.add(n);
        }
      }
    }
    if (inactiveIds.size > 0 && typeof pruneDeadZeroOneCreatorsFn === 'function') {
      const competitorIds = [...inactiveIds].sort((a, b) => a - b);
      const baseRes = await pruneDeadZeroOneCreatorsFn(targetSql, {
        competitorIds,
        includeUnsynced: true,
        confirmedDead: true,
        deadReason: 'inactive'
      });
      for (const id of (baseRes?.deleted_ids || [])) {
        const n = Number(id);
        if (Number.isInteger(n) && n > 0) deletedIdsSet.add(n);
      }
      for (const u of (baseRes?.deleted_usernames || [])) {
        const cleanU = normalizePinterestUsername(u) || String(u || '').toLowerCase().trim();
        if (cleanU) deletedUsernamesSet.add(cleanU);
      }
      for (const pid of (baseRes?.protected_ids || [])) {
        const n = Number(pid);
        if (Number.isInteger(n) && n > 0) protectedIdsSet.add(n);
      }
      deletedWatchlistCount += Number(baseRes?.deleted_watchlist_count || 0);
    }
    const deletedIds = [...deletedIdsSet].sort((a, b) => a - b);
    const tombstonedIds = [...tombstonedIdsSet].sort((a, b) => a - b);
    return {
      deleted_count: deletedIds.length,
      deleted_ids: deletedIds,
      deleted_usernames: [...deletedUsernamesSet].sort(),
      deleted_watchlist_count: deletedWatchlistCount,
      protected_ids: [...protectedIdsSet].sort((a, b) => a - b),
      tombstoned_count: tombstonedIds.length,
      tombstoned_ids: tombstonedIds
    };
  } catch (err) {
    console.warn('[Phase 1A] pruneDeadZeroOneCreators delegation warning:', redactSecrets(err?.message || String(err)));
    return emptyRes;
  }
}

/**
 * Phase 1A: Daily lightweight zero-cookie `UserResource/get` pulse + owner-locked zero-cookie
 * `BoardsResource/get` metadata delta sync (Watchlist OR active `full_sweep` campaign creators
 * by default; unrestricted when `ownerLockedBoardsMeta = false` for manual targeted pulses)
 * with immediate single-strike `(0, 0)` / `(1, 1)` / `404` purge in the same pass.
 */
export async function runPhase1ABatchPulse(
  targetSql,
  accounts = [],
  {
    signal = null,
    fetchUserResourceFn = fetchUserResource,
    flushProfilesFn = flushCreatorProfilesChunk,
    pruneDeadZeroOneCreatorsFn = pruneDeadZeroOneCreators,
    syncBoardsMetadataFn = syncCompetitorBoardsMetadata,
    syncBoardsMetadata = undefined,
    ownerLockedBoardsMeta = true,
    workspaceId = null,
    concurrency = 6,
    batchSize = 100,
    skipJitter = false
  } = {}
) {
  if (!Array.isArray(accounts) || accounts.length === 0 || signal?.aborted) {
    return { accountsProcessed: 0, flushedCount: 0, deadIds: new Set(), prunedCount: 0, boardsSyncedCount: 0, skippedBoardsCount: 0 };
  }
  const liveBoardTargets = [];
  const shouldSyncBoardsMeta = syncBoardsMetadata !== undefined
    ? Boolean(syncBoardsMetadata)
    : (syncBoardsMetadataFn !== syncCompetitorBoardsMetadata || fetchUserResourceFn === fetchUserResource);

  console.log(`\n[*] [Phase 1A] Lightweight Zero-Cookie Pulse for ${accounts.length} active creator(s) (Semaphore: ${concurrency}, Batch: ${batchSize})...`);
  const accountIds = accounts.map((a) => Number(a.id)).filter((id) => Number.isInteger(id) && id > 0);
  const historyMap = new Map();

  if (accountIds.length > 0) {
    try {
      const histRows = await targetSql`
        WITH p24 AS (
          SELECT DISTINCT ON (competitor_id)
            competitor_id, monthly_reach, profile_views, total_pins, total_boards
          FROM competitor_history_snapshots
          WHERE competitor_id = ANY(${accountIds}::int[])
            AND recorded_date < (NOW() AT TIME ZONE 'UTC')::date
          ORDER BY competitor_id, recorded_date DESC
        ),
        b7d AS (
          SELECT DISTINCT ON (competitor_id)
            competitor_id, monthly_reach, profile_views, total_pins, total_boards
          FROM competitor_history_snapshots
          WHERE competitor_id = ANY(${accountIds}::int[])
            AND recorded_date <= ((NOW() AT TIME ZONE 'UTC')::date - INTERVAL '6 days')::date
          ORDER BY competitor_id, recorded_date DESC
        ),
        earliest AS (
          SELECT DISTINCT ON (competitor_id)
            competitor_id, monthly_reach, profile_views, total_pins, total_boards
          FROM competitor_history_snapshots
          WHERE competitor_id = ANY(${accountIds}::int[])
            AND recorded_date < (NOW() AT TIME ZONE 'UTC')::date
          ORDER BY competitor_id, recorded_date ASC
        )
        SELECT
          u.cid AS competitor_id,
          row_to_json(p24) AS prior_24h,
          COALESCE(row_to_json(b7d), row_to_json(earliest)) AS baseline_7d
        FROM unnest(${accountIds}::int[]) AS u(cid)
        LEFT JOIN p24 ON p24.competitor_id = u.cid
        LEFT JOIN b7d ON b7d.competitor_id = u.cid
        LEFT JOIN earliest ON earliest.competitor_id = u.cid;
      `;
      for (const hr of (histRows || [])) {
        historyMap.set(Number(hr.competitor_id), {
          prior24h: hr.prior_24h || null,
          baseline7d: hr.baseline_7d || null
        });
      }
    } catch (hErr) {
      console.warn('[Phase 1A] Batch history baseline lookup warning:', redactSecrets(hErr?.message || String(hErr)));
    }
  }

  let pulseBuffer = [];
  let accountsProcessed = 0;
  let flushedCount = 0;
  const pulseFlushSem = new Semaphore(1);
  const deadEntries = [];
  const deadIds = new Set();
  const tombstone404Entries = [];
  const tombstonedIds = new Set();

  const flushPulseBatch = async (chunk) => {
    if (!chunk || chunk.length === 0) return;
    const sortedChunk = [...chunk].sort((a, b) => Number(a.competitor_id) - Number(b.competitor_id));

    await pulseFlushSem.run(async () => {
      try {
        await flushProfilesFn(targetSql, sortedChunk);

        await targetSql`
          INSERT INTO competitor_history_snapshots (
            competitor_id, monthly_reach, profile_views, follower_count,
            total_pins, total_boards, recorded_date, metadata
          )
          SELECT
            u.competitor_id, u.monthly_reach, u.profile_views, u.follower_count,
            u.total_pins, u.total_boards, (NOW() AT TIME ZONE 'UTC')::date, COALESCE(u.snap_meta, '{}'::jsonb)
          FROM jsonb_to_recordset(${jsonbParam(targetSql, sortedChunk)}) AS u(
            competitor_id int, monthly_reach bigint, profile_views bigint,
            follower_count int, total_pins int, total_boards int, snap_meta jsonb
          )
          ON CONFLICT (competitor_id, recorded_date) DO UPDATE SET
            monthly_reach = CASE
              WHEN EXCLUDED.monthly_reach = ${PINTEREST_CEILING_VALUE} AND competitor_history_snapshots.monthly_reach > ${PINTEREST_CEILING_VALUE} THEN competitor_history_snapshots.monthly_reach
              WHEN EXCLUDED.monthly_reach > 0 THEN EXCLUDED.monthly_reach
              ELSE competitor_history_snapshots.monthly_reach
            END,
            profile_views = CASE
              WHEN EXCLUDED.profile_views = ${PINTEREST_CEILING_VALUE} AND competitor_history_snapshots.profile_views > ${PINTEREST_CEILING_VALUE} THEN competitor_history_snapshots.profile_views
              WHEN EXCLUDED.profile_views > 0 THEN EXCLUDED.profile_views
              ELSE competitor_history_snapshots.profile_views
            END,
            follower_count = CASE WHEN EXCLUDED.follower_count > 0 THEN EXCLUDED.follower_count ELSE competitor_history_snapshots.follower_count END,
            total_pins = GREATEST(competitor_history_snapshots.total_pins, EXCLUDED.total_pins),
            total_boards = GREATEST(competitor_history_snapshots.total_boards, EXCLUDED.total_boards),
            metadata = (CASE WHEN jsonb_typeof(competitor_history_snapshots.metadata) = 'object' THEN competitor_history_snapshots.metadata ELSE '{}'::jsonb END) || (CASE WHEN jsonb_typeof(EXCLUDED.metadata) = 'object' THEN EXCLUDED.metadata ELSE '{}'::jsonb END)
          WHERE
            competitor_history_snapshots.monthly_reach IS DISTINCT FROM EXCLUDED.monthly_reach
            OR competitor_history_snapshots.profile_views IS DISTINCT FROM EXCLUDED.profile_views
            OR competitor_history_snapshots.follower_count IS DISTINCT FROM EXCLUDED.follower_count
            OR competitor_history_snapshots.total_pins IS DISTINCT FROM EXCLUDED.total_pins
            OR competitor_history_snapshots.total_boards IS DISTINCT FROM EXCLUDED.total_boards;
        `;
        flushedCount += sortedChunk.length;
      } catch (flushErr) {
        console.warn('[Phase 1A] Batch pulse upsert warning:', redactSecrets(flushErr?.message || String(flushErr)));
      }
    });
  };

  const pulseSem = new Semaphore(Math.max(1, Number(concurrency) || 6));
  await Promise.allSettled(accounts.map((acc) => pulseSem.run(async () => {
    if (signal?.aborted) return;
    const cleanUser = String(acc?.username || '').replace(/^@+/, '').trim();
    if (!cleanUser) return;

    try {
      const res = await fetchUserResourceFn(cleanUser, '');
      if (!res?.ok) {
        const rawStatus = Number(res?.httpStatus ?? res?.status ?? 0);
        if (res?.notFound === true || rawStatus === 404 || rawStatus === 410) {
          const httpStatus = rawStatus === 410 ? 410 : 404;
          tombstone404Entries.push({ id: Number(acc.id), username: cleanUser, httpStatus });
          tombstonedIds.add(Number(acc.id));
        }
        return;
      }

      const rawReach = Number(res.monthly_reach ?? res.total_audience ?? 0);
      const rawViews = Number(res.profile_views ?? res.monthly_views ?? 0);
      const hasRawPins = res.total_pins != null || res.pin_count != null;
      const rawPins = hasRawPins ? Math.max(0, Number(res.total_pins ?? res.pin_count ?? 0)) : null;
      const hasRawBoards = res.total_boards != null || res.board_count != null;
      const rawBoards = hasRawBoards ? Math.max(0, Number(res.total_boards ?? res.board_count ?? 0)) : null;
      const rawFollowers = Number(res.follower_count ?? 0);
      const rawFollowing = Number(res.following_count ?? 0);
      const avatarUrl = res.avatar_url || acc.avatar_url || null;
      const displayName = res.display_name || acc.display_name || cleanUser;
      const bio = (res.bio !== undefined && res.bio !== null && String(res.bio).trim() !== '') ? String(res.bio) : (acc.bio || null);
      const websiteUrl = (res.website_url ? (sanitizeDestinationUrl(String(res.website_url)) || null) : null) || (acc.website_url || null);

      const prevExistingReach = Number(acc.monthly_reach || 0);
      const prevExistingViews = Number(acc.profile_views || 0);
      const prevExistingPins = Number(acc.total_pins || 0);
      const prevExistingBoards = Number(acc.total_boards || 0);
      const prevExistingFollowers = Number(acc.follower_count || 0);
      const prevExistingFollowing = Number(acc.following_count || 0);

      const hist = historyMap.get(Number(acc.id)) || {};
      const prior24h = hist.prior24h || null;
      const baseline7d = hist.baseline7d || null;

      const priorReach = Number(prior24h?.monthly_reach || 0);
      const priorViews = Number(prior24h?.profile_views || 0);
      const baselineReach = Number(baseline7d?.monthly_reach || 0);
      const baselineViews = Number(baseline7d?.profile_views || 0);

      if (isDeadZeroOrOneCreator({ monthly_reach: rawReach, profile_views: rawViews, is_synced: true })) {
        deadEntries.push({ id: Number(acc.id), username: cleanUser, deadReason: 'inactive' });
        deadIds.add(Number(acc.id));
        return;
      }

      const monthlyReach = normalizeCeilingMetric(rawReach, prevExistingReach, priorReach, baselineReach);
      const profileViews = normalizeCeilingMetric(rawViews, prevExistingViews, priorViews, baselineViews);
      if (isDeadZeroOrOneCreator({ monthly_reach: monthlyReach, profile_views: profileViews, is_synced: true })) {
        deadEntries.push({ id: Number(acc.id), username: cleanUser, deadReason: 'inactive' });
        deadIds.add(Number(acc.id));
        return;
      }

      const totalPins = (rawPins !== null && Number.isFinite(rawPins)) ? Math.max(rawPins, prevExistingPins) : prevExistingPins;
      const totalBoards = (rawBoards !== null && Number.isFinite(rawBoards)) ? Math.max(rawBoards, prevExistingBoards) : prevExistingBoards;
      const followers = rawFollowers > 0 ? rawFollowers : prevExistingFollowers;
      const following = rawFollowing > 0 ? Math.max(rawFollowing, prevExistingFollowing) : prevExistingFollowing;

      const deltaReach24h = prior24h ? sanitizeCeilingDelta(monthlyReach, priorReach, rawReach) : 0;
      const deltaViews24h = prior24h ? sanitizeCeilingDelta(profileViews, priorViews, rawViews) : 0;
      const deltaPins24h = prior24h ? (totalPins - Number(prior24h.total_pins || 0)) : 0;
      const deltaBoards24h = prior24h ? (totalBoards - Number(prior24h.total_boards || 0)) : 0;

      const reachDelta7d = baseline7d ? sanitizeCeilingDelta(monthlyReach, baselineReach, rawReach) : 0;
      const viewsDelta7d = baseline7d ? sanitizeCeilingDelta(profileViews, baselineViews, rawViews) : 0;
      const pinsDelta7d = baseline7d ? (totalPins - Number(baseline7d.total_pins || 0)) : 0;
      const boardsDelta7d = baseline7d ? (totalBoards - Number(baseline7d.total_boards || 0)) : 0;

      const metaUpdate = {};
      for (const k of ['account_created_at', 'last_pin_save_time', 'pinterest_id', 'group_board_count', 'domain_verified', 'is_verified_merchant', 'is_partner', 'has_catalog', 'video_pin_count', 'story_pin_count']) {
        if (res[k] !== undefined && res[k] !== null && res[k] !== '') metaUpdate[k] = res[k];
      }

      const prevProfStatus = String(acc?.metadata?.profile_status || '').trim().toLowerCase();
      const wasRemoved404 = (
        String(acc?.activity_status || '').trim().toLowerCase() === 'removed_404' ||
        prevProfStatus === 'removed_404' || prevProfStatus === 'not_found' || prevProfStatus === 'gone'
      );
      let activityStatus = 'just now';
      if (wasRemoved404) {
        activityStatus = 'active';
        metaUpdate.profile_status = 'active';
        metaUpdate.removed_at = null;
        metaUpdate.http_status = 200;
        metaUpdate.restored_at = new Date().toISOString();
      } else if (res.last_pin_save_time) {
        const diffMs = Date.now() - new Date(res.last_pin_save_time).getTime();
        if (!isNaN(diffMs) && diffMs > 0) {
          const diffHours = Math.floor(diffMs / (1000 * 60 * 60));
          const diffDays = Math.floor(diffHours / 24);
          activityStatus = diffDays >= 1 ? `${diffDays}d ago` : (diffHours >= 1 ? `${diffHours}h ago` : 'just now');
        }
      }

      const snapMeta = {
        delta_reach_24h: deltaReach24h,
        reach_delta_7d: reachDelta7d,
        delta_views_24h: deltaViews24h,
        views_delta_7d: viewsDelta7d,
        delta_pins_24h: deltaPins24h,
        pins_delta_7d: pinsDelta7d,
        delta_boards_24h: deltaBoards24h,
        boards_delta_7d: boardsDelta7d
      };

      pulseBuffer.push({
        competitor_id: Number(acc.id),
        display_name: displayName,
        avatar_url: avatarUrl,
        bio,
        website_url: websiteUrl,
        monthly_reach: monthlyReach,
        delta_reach_24h: deltaReach24h,
        reach_delta_7d: reachDelta7d,
        profile_views: profileViews,
        delta_views_24h: deltaViews24h,
        views_delta_7d: viewsDelta7d,
        total_pins: totalPins,
        delta_pins_24h: deltaPins24h,
        pins_delta_7d: pinsDelta7d,
        total_boards: totalBoards,
        delta_boards_24h: deltaBoards24h,
        boards_delta_7d: boardsDelta7d,
        follower_count: followers,
        following_count: following,
        activity_status: activityStatus,
        tracking_mode: acc.tracking_mode || 'full',
        custom_label: acc.custom_label || '',
        meta_update: metaUpdate,
        snap_meta: snapMeta
      });

      liveBoardTargets.push({ competitorId: Number(acc.id), username: cleanUser, totalBoards });
      if (pulseBuffer.length >= batchSize) {
        const chunkToFlush = pulseBuffer.splice(0, batchSize);
        await flushPulseBatch(chunkToFlush);
      }
    } catch (pErr) {
      console.warn(`[!] [Phase 1A] Pulse sync warning for ${redactCreator(cleanUser, { id: acc.id })}:`, redactSecrets(pErr?.message || String(pErr)));
    } finally {
      accountsProcessed++;
      if (accountsProcessed % 50 === 0) {
        console.log(`  [Phase 1A Progress] Inspected ${accountsProcessed}/${accounts.length} active creators...`);
      }
      if (!skipJitter) {
        await sleep(randomJitterMs(120, 250));
      }
    }
  })));

  if (pulseBuffer.length > 0) {
    const remaining = pulseBuffer.splice(0, pulseBuffer.length);
    await flushPulseBatch(remaining);
  }

  let tombstonedCount = 0;
  if (tombstone404Entries.length > 0) {
    try {
      const tombRes = await markCompetitorRemoved404(targetSql, { entries: tombstone404Entries });
      tombstonedCount = Number(tombRes?.tombstoned_count || 0);
    } catch (tombErr) {
      console.warn('[!] [Phase 1A] Removed 404 tombstone warning:', redactSecrets(tombErr?.message || String(tombErr)));
    }
  }

  let prunedCount = 0;
  if (deadEntries.length > 0) {
    try {
      const pruneRes = await purgeDeadCreatorsImmediate(targetSql, deadEntries, { pruneDeadZeroOneCreatorsFn });
      prunedCount = Number(pruneRes?.deleted_count || 0);
      console.log(`[✓] [Phase 1A] Permanently purged ${prunedCount} dead (0/0 or 1/1) creator account(s) immediately.`);
    } catch (pruneErr) {
      console.warn('[!] [Phase 1A] Dead creator immediate purge warning:', redactSecrets(pruneErr?.message || String(pruneErr)));
    }
  }

  let boardsSyncedCount = 0;
  let skippedBoardsCount = 0;
  if (shouldSyncBoardsMeta && liveBoardTargets.length > 0 && typeof syncBoardsMetadataFn === 'function' && !signal?.aborted) {
    const boardsPass = await syncPhase1ABoardsMetadataPass(targetSql, liveBoardTargets, {
      ownerLockedBoardsMeta,
      workspaceId,
      syncBoardsMetadataFn,
      concurrency,
      skipJitter,
      signal
    });
    boardsSyncedCount = boardsPass.boardsSyncedCount;
    skippedBoardsCount = boardsPass.skippedBoardsCount;
  }

  console.log(`[✓] [Phase 1A] Completed batch pulse for ${accounts.length} creators (flushed=${flushedCount}, boardsMeta=${boardsSyncedCount}, boardsSkipped=${skippedBoardsCount}, tombstoned404=${tombstonedCount}, pruned=${prunedCount}).`);
  return { accountsProcessed, flushedCount, deadIds, tombstonedIds, tombstonedCount, prunedCount, boardsSyncedCount, skippedBoardsCount };
}
