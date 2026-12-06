/**
 * scripts/lib/creator-velocity-phase1a.mjs
 *
 * Phase 1A: Daily lightweight zero-cookie `UserResource/get` pulse + immediate
 * zero-tolerance `(0, 0)` & `(1, 1)` dead-account purge in the same pass.
 */

import { jsonbParam, runInTx } from '../../src/db/client.mjs';
import {
  normalizePinterestUsername,
  isDeadZeroOrOneCreator
} from '../../src/domain/normalizers.mjs';
import { pruneDeadZeroOneCreators } from '../../src/modules/creators/competitors-crud.mjs';
import { pruneOrphanCandidateGraphNodes } from '../../src/modules/related-pins/graph-writer.mjs';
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
import { redactCreator } from './ci-redaction.mjs';

/**
 * Immediately and unconditionally purges confirmed dead `(0, 0)` / `(1, 1)` creator
 * profiles in the same pass with zero multi-strike, sync-date, or exemption gates.
 * Cascades `competitor_seed_pins`, `workspace_watchlist`, `folder_competitor_items`,
 * `competitor_boards`, `competitor_board_pins`, `competitor_history_snapshots`,
 * and `workspace_creator_tracked_pins`.
 */
export async function purgeDeadCreatorsImmediate(
  targetSql,
  deadEntries = [],
  { pruneDeadZeroOneCreatorsFn = pruneDeadZeroOneCreators } = {}
) {
  if (!targetSql || !Array.isArray(deadEntries) || deadEntries.length === 0) {
    return { deleted_count: 0, deleted_ids: [], deleted_usernames: [], deleted_watchlist_count: 0 };
  }

  const normalizedMap = new Map();
  for (const item of deadEntries) {
    const id = Number(typeof item === 'object' && item !== null ? item.id : item);
    if (!Number.isInteger(id) || id <= 0) continue;
    const rawUser = typeof item === 'object' && item !== null ? item.username : '';
    const cleanUser = normalizePinterestUsername(rawUser) || String(rawUser || '').replace(/^@+/, '').trim().toLowerCase();
    if (!normalizedMap.has(id) || (cleanUser && !normalizedMap.get(id))) {
      normalizedMap.set(id, cleanUser);
    }
  }

  const allIds = [...normalizedMap.keys()].sort((a, b) => a - b);
  if (allIds.length === 0) {
    return { deleted_count: 0, deleted_ids: [], deleted_usernames: [], deleted_watchlist_count: 0 };
  }

  const deletedIdsSet = new Set();
  const deletedUsernamesSet = new Set();
  let deletedWatchlistCount = 0;

  if (typeof pruneDeadZeroOneCreatorsFn === 'function') {
    try {
      const baseRes = await pruneDeadZeroOneCreatorsFn(targetSql, {
        competitorIds: allIds,
        requireMultiStrike: false,
        includeUnsynced: true
      });
      for (const id of (baseRes?.deleted_ids || [])) {
        if (Number.isInteger(Number(id))) deletedIdsSet.add(Number(id));
      }
      for (const u of (baseRes?.deleted_usernames || [])) {
        if (u) deletedUsernamesSet.add(String(u).toLowerCase());
      }
      deletedWatchlistCount += Number(baseRes?.deleted_watchlist_count || 0);
    } catch (err) {
      console.warn('[Phase 1A] pruneDeadZeroOneCreators immediate delegation warning:', redactSecrets(err?.message || String(err)));
    }
  }

  const remainingIds = allIds.filter((id) => !deletedIdsSet.has(id));
  if (remainingIds.length > 0 && typeof targetSql === 'function') {
    await runInTx(targetSql, async (tx) => {
      const existingRows = await tx`
        SELECT id, username
        FROM public.competitor_profiles
        WHERE id = ANY(${remainingIds}::int[]);
      `;
      const targetIds = [];
      const targetUsernames = new Set();
      for (const id of remainingIds) {
        const knownUser = normalizedMap.get(id);
        if (knownUser) targetUsernames.add(knownUser);
      }
      for (const row of (existingRows || [])) {
        const numId = Number(row?.id);
        if (Number.isInteger(numId) && numId > 0) targetIds.push(numId);
        const normUser = normalizePinterestUsername(row?.username) || String(row?.username || '').replace(/^@+/, '').trim().toLowerCase();
        if (normUser) targetUsernames.add(normUser);
      }
      const deleteIds = targetIds.length > 0 ? [...new Set(targetIds)].sort((a, b) => a - b) : remainingIds;
      const usernameList = [...targetUsernames];

      const deletedSeeds = await tx`
        DELETE FROM public.competitor_seed_pins
        WHERE competitor_id = ANY(${deleteIds}::int[])
        RETURNING pin_id;
      `;
      if (Array.isArray(deletedSeeds) && deletedSeeds.length > 0) {
        await pruneOrphanCandidateGraphNodes(tx, deletedSeeds.map((r) => r.pin_id));
      }

      if (usernameList.length > 0) {
        const wwDeleted = await tx`
          DELETE FROM public.workspace_watchlist
          WHERE entity_type = 'creator'
            AND LOWER(LTRIM(BTRIM(entity_key), '@')) = ANY(${usernameList}::text[])
          RETURNING id;
        `;
        deletedWatchlistCount += Array.isArray(wwDeleted) ? wwDeleted.length : 0;
      }

      const deletedProfiles = await tx`
        DELETE FROM public.competitor_profiles
        WHERE id = ANY(${deleteIds}::int[])
        RETURNING id, username;
      `;
      for (const r of (deletedProfiles || [])) {
        const numId = Number(r?.id);
        if (Number.isInteger(numId) && numId > 0) deletedIdsSet.add(numId);
        const normUser = normalizePinterestUsername(r?.username) || String(r?.username || '').replace(/^@+/, '').trim().toLowerCase();
        if (normUser) deletedUsernamesSet.add(normUser);
      }
    });
  }

  const finalIds = [...deletedIdsSet].sort((a, b) => a - b);
  const finalUsernames = [...deletedUsernamesSet].sort();
  return {
    deleted_count: finalIds.length,
    deleted_ids: finalIds,
    deleted_usernames: finalUsernames,
    deleted_watchlist_count: deletedWatchlistCount
  };
}

/**
 * Phase 1A: Daily lightweight zero-cookie `UserResource/get` pulse for active creators
 * with immediate zero-tolerance `(0, 0)` & `(1, 1)` purge in the same pass.
 */
export async function runPhase1ABatchPulse(
  targetSql,
  accounts = [],
  {
    signal = null,
    fetchUserResourceFn = fetchUserResource,
    flushProfilesFn = flushCreatorProfilesChunk,
    pruneDeadZeroOneCreatorsFn = pruneDeadZeroOneCreators,
    concurrency = 6,
    batchSize = 100,
    skipJitter = false
  } = {}
) {
  if (!Array.isArray(accounts) || accounts.length === 0 || signal?.aborted) {
    return { accountsProcessed: 0, flushedCount: 0, deadIds: new Set(), prunedCount: 0 };
  }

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
            total_pins = EXCLUDED.total_pins,
            total_boards = EXCLUDED.total_boards,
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
      if (!res?.ok) return;

      const rawReach = Number(res.monthly_reach ?? res.total_audience ?? 0);
      const rawViews = Number(res.profile_views ?? res.monthly_views ?? 0);
      const hasRawPins = res.total_pins != null || res.pin_count != null;
      const rawPins = hasRawPins ? Math.max(0, Number(res.total_pins ?? res.pin_count ?? 0)) : null;
      const hasRawBoards = res.total_boards != null || res.board_count != null;
      const rawBoards = hasRawBoards ? Math.max(0, Number(res.total_boards ?? res.board_count ?? 0)) : null;
      const rawFollowers = Number(res.follower_count ?? 0);
      const avatarUrl = res.avatar_url || acc.avatar_url || null;
      const displayName = res.display_name || acc.display_name || cleanUser;

      const prevExistingReach = Number(acc.monthly_reach || 0);
      const prevExistingViews = Number(acc.profile_views || 0);
      const prevExistingPins = Number(acc.total_pins || 0);
      const prevExistingBoards = Number(acc.total_boards || 0);
      const prevExistingFollowers = Number(acc.follower_count || 0);

      const hist = historyMap.get(Number(acc.id)) || {};
      const prior24h = hist.prior24h || null;
      const baseline7d = hist.baseline7d || null;

      const priorReach = Number(prior24h?.monthly_reach || 0);
      const priorViews = Number(prior24h?.profile_views || 0);
      const baselineReach = Number(baseline7d?.monthly_reach || 0);
      const baselineViews = Number(baseline7d?.profile_views || 0);

      if (isDeadZeroOrOneCreator({ monthly_reach: rawReach, profile_views: rawViews, is_synced: true })) {
        deadEntries.push({ id: Number(acc.id), username: cleanUser });
        deadIds.add(Number(acc.id));
        return;
      }

      const monthlyReach = normalizeCeilingMetric(rawReach, prevExistingReach, priorReach, baselineReach);
      const profileViews = normalizeCeilingMetric(rawViews, prevExistingViews, priorViews, baselineViews);
      if (isDeadZeroOrOneCreator({ monthly_reach: monthlyReach, profile_views: profileViews, is_synced: true })) {
        deadEntries.push({ id: Number(acc.id), username: cleanUser });
        deadIds.add(Number(acc.id));
        return;
      }

      const totalPins = (rawPins !== null && Number.isFinite(rawPins)) ? rawPins : prevExistingPins;
      const totalBoards = (rawBoards !== null && Number.isFinite(rawBoards)) ? rawBoards : prevExistingBoards;
      const followers = rawFollowers > 0 ? rawFollowers : prevExistingFollowers;

      const deltaReach24h = prior24h ? sanitizeCeilingDelta(monthlyReach, priorReach, rawReach) : 0;
      const deltaViews24h = prior24h ? sanitizeCeilingDelta(profileViews, priorViews, rawViews) : 0;
      const deltaPins24h = prior24h ? (totalPins - Number(prior24h.total_pins || 0)) : 0;
      const deltaBoards24h = prior24h ? (totalBoards - Number(prior24h.total_boards || 0)) : 0;

      const reachDelta7d = baseline7d ? sanitizeCeilingDelta(monthlyReach, baselineReach, rawReach) : 0;
      const viewsDelta7d = baseline7d ? sanitizeCeilingDelta(profileViews, baselineViews, rawViews) : 0;
      const pinsDelta7d = baseline7d ? (totalPins - Number(baseline7d.total_pins || 0)) : 0;
      const boardsDelta7d = baseline7d ? (totalBoards - Number(baseline7d.total_boards || 0)) : 0;

      const metaUpdate = {};
      for (const k of ['account_created_at', 'last_pin_save_time', 'pinterest_id', 'group_board_count', 'domain_verified', 'is_verified_merchant', 'has_catalog', 'video_pin_count', 'story_pin_count']) {
        if (res[k] !== undefined && res[k] !== null && res[k] !== '') metaUpdate[k] = res[k];
      }

      let activityStatus = 'just now';
      if (res.last_pin_save_time) {
        const diffMs = Date.now() - new Date(res.last_pin_save_time).getTime();
        if (!isNaN(diffMs) && diffMs > 0) {
          const diffHours = Math.floor(diffMs / (1000 * 60 * 60));
          const diffDays = Math.floor(diffHours / 24);
          activityStatus = diffDays >= 1 ? `${diffDays}d ago` : (diffHours >= 1 ? `${diffHours}h ago` : 'just now');
        }
      }

      const snapMeta = {
        total_saves: 0,
        total_repins: 0,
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
        activity_status: activityStatus,
        tracking_mode: acc.tracking_mode || 'full',
        custom_label: acc.custom_label || '',
        meta_update: metaUpdate,
        snap_meta: snapMeta
      });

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

  console.log(`[✓] [Phase 1A] Completed batch pulse for ${accounts.length} creators (flushed=${flushedCount}, pruned=${prunedCount}).`);
  return { accountsProcessed, flushedCount, deadIds, prunedCount };
}
