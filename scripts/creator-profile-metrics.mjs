#!/usr/bin/env node
/**
 * scripts/creator-profile-metrics.mjs
 *
 * Prong 1 Dedicated Zero-Cookie Creator Profile Metrics CLI & Shard Planner.
 * - Zero cookies, zero board sweeps, zero `workspace_watchlist` writes.
 * - Hydrates public profile header metrics (`monthly_reach`, `profile_views`,
 *   `total_pins`, `total_boards`, `follower_count`, `display_name`, `avatar_url`,
 *   `website_url`), suppresses `10,000,001` (10M+) ceiling anomalies, writes
 *   `competitor_history_snapshots`, and runs Watchlist-safe dead `0/0` & `1/1` pruning
 *   (NEVER deleting a creator present in `workspace_watchlist` across ANY workspace).
 * - Scoped 1-to-1 with orphan-creator reapers to accepted/active discovery surfaces,
 *   strictly excluding raw unpromoted `candidate_graph_nodes`.
 */

import fs from 'node:fs';
import { createSqlClient } from '../src/db/client.mjs';
import { closeSafeExternalFetch } from '../src/lib/net-guard.mjs';
import { loadDotEnvIfPresent } from './lib/fleet-runner.mjs';
import { startInstaBoxActivityLease } from './lib/fleet-lease-and-http.mjs';
import {
  fetchUserResource,
  PINTEREST_CEILING_VALUE,
  normalizeCeilingMetric,
  sanitizeCeilingDelta,
  randomJitterMs,
  sleep
} from '../src/core/pinterest/index.mjs';
import {
  decodeHtmlEntities,
  isDeadZeroOrOneCreator
} from '../src/domain/normalizers.mjs';
import { sanitizeDestinationUrl, sanitizeHttpUrl } from '../src/domain/wire-sanitizer.mjs';
import {
  markCompetitorRemoved404,
  pruneDeadZeroOneCreators
} from '../src/modules/creators/competitors-crud.mjs';
import { Semaphore } from '../src/utils.mjs';
import { redactSecrets } from '../src/http/security-and-response.mjs';
import { redactCreator } from '../src/lib/ci-redaction.mjs';
import {
  MAX_CREATOR_METRICS_SHARDS,
  computeCreatorMetricsShardCount,
  countDueCreatorMetricsTargets,
  loadDueCreatorMetricsTargets,
  loadCreatorHistoryBaselinesBatch,
  upsertCreatorProfileMetricsBatch
} from './lib/creator-profile-metrics-queries.mjs';
import {
  CREATOR_PROFILE_NEG_DEAD_TTL_SECONDS,
  CREATOR_PROFILE_NEG_TRANSIENT_TTL_SECONDS,
  classifyFetchedCreatorProfile,
  upsertCreatorProfileNegCacheBatch,
  upsertCreatorNonBusinessCacheBatch,
  stampCreatorProfileAttemptedBatch
} from '../src/modules/fanout/creator-metrics-due-sql.mjs';

const VALID_MODES = new Set(['due_only', 'workspace_sync', 'force_all']);
const SYNC_META_KEYS = [
  'account_created_at', 'last_pin_save_time', 'pinterest_id',
  'group_board_count', 'domain_verified', 'is_verified_merchant',
  'is_partner', 'has_catalog', 'video_pin_count', 'story_pin_count'
];

function parsePositiveIntOrNull(raw) {
  if (raw === undefined || raw === null) return null;
  const s = String(raw).trim();
  if (!s || s.toLowerCase() === 'all') return null;
  if (!/^\d+$/.test(s)) return null;
  const n = Number.parseInt(s, 10);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function parseBoolFlag(raw) {
  const s = String(raw || '').trim().toLowerCase();
  return s === 'true' || s === '1' || s === 'yes';
}

function getArgValue(argv, names) {
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    for (const name of names) {
      if (token === name && i + 1 < argv.length) return argv[i + 1];
      if (token.startsWith(`${name}=`)) return token.slice(name.length + 1);
    }
  }
  return undefined;
}

function hasFlag(argv, names) {
  return argv.some((token) => names.some((n) => token === n || token === `${n}=true` || token === `${n}=1`));
}

function parseCliArgs(argv = process.argv.slice(2), env = process.env) {
  const rawMode = (getArgValue(argv, ['--mode']) ?? env.CREATOR_METRICS_MODE ?? 'due_only').trim().toLowerCase();
  const mode = VALID_MODES.has(rawMode) ? rawMode : 'due_only';
  const plan = hasFlag(argv, ['--plan']);
  const workspaceId = parsePositiveIntOrNull(getArgValue(argv, ['--workspace-id', '--workspace_id']) ?? env.WORKSPACE_ID);
  const folderId = parsePositiveIntOrNull(getArgValue(argv, ['--folder-id', '--folder_id']) ?? env.FOLDER_ID);
  const forceRefresh = hasFlag(argv, ['--force-refresh', '--force'])
    || parseBoolFlag(getArgValue(argv, ['--force-refresh', '--force']) ?? env.FORCE_REFRESH)
    || mode === 'force_all';
  const triggerSource = String(getArgValue(argv, ['--trigger-source']) ?? env.TRIGGER_SOURCE ?? 'manual').trim().toLowerCase() || 'manual';

  const rawTotal = getArgValue(argv, ['--worker-total', '--shard-total']) ?? env.WORKER_TOTAL ?? '1';
  const workerTotal = Math.max(1, Math.min(MAX_CREATOR_METRICS_SHARDS, Number.parseInt(rawTotal, 10) || 1));
  const rawIndex = getArgValue(argv, ['--worker-index', '--shard-index']) ?? env.WORKER_INDEX ?? '0';
  const workerIndex = Math.max(0, Math.min(workerTotal - 1, Number.parseInt(rawIndex, 10) || 0));

  const rawConc = getArgValue(argv, ['--concurrency']) ?? env.CONCURRENCY ?? '6';
  const concurrency = Math.max(1, Math.min(10, Number.parseInt(rawConc, 10) || 6));

  return {
    plan, mode, workspaceId, folderId, forceRefresh,
    triggerSource, workerIndex, workerTotal, concurrency
  };
}

function writeGithubOutput(entries) {
  const outPath = process.env.GITHUB_OUTPUT;
  if (!outPath) return;
  const lines = Object.entries(entries).map(([k, v]) => `${k}=${String(v)}`);
  fs.appendFileSync(outPath, `${lines.join('\n')}\n`, 'utf8');
}

function computeActivityStatus(lastPinSaveTime) {
  if (!lastPinSaveTime) return 'just now';
  const diffMs = Date.now() - new Date(lastPinSaveTime).getTime();
  if (!Number.isFinite(diffMs) || diffMs <= 0) return 'just now';
  const diffHours = Math.floor(diffMs / 3_600_000);
  const diffDays = Math.floor(diffHours / 24);
  if (diffDays >= 1) return `${diffDays}d ago`;
  return diffHours >= 1 ? `${diffHours}h ago` : 'just now';
}

function buildProfileMetricRecord(acc, res, hist = {}) {
  const cleanUser = acc.username;
  const rawReach = Number(res.monthly_reach ?? res.total_audience ?? 0);
  const rawViews = Number(res.profile_views ?? res.monthly_views ?? 0);
  const rawPins = (res.total_pins != null || res.pin_count != null) ? Math.max(0, Number(res.total_pins ?? res.pin_count ?? 0)) : null;
  const rawBoards = (res.total_boards != null || res.board_count != null) ? Math.max(0, Number(res.total_boards ?? res.board_count ?? 0)) : null;
  const rawFollowers = Math.max(0, Number(res.follower_count ?? 0));
  const rawFollowing = Math.max(0, Number(res.following_count ?? 0));

  if (isDeadZeroOrOneCreator({ monthly_reach: rawReach, profile_views: rawViews, is_synced: true })) {
    return { dead: true, deadReason: 'inactive' };
  }

  const prevReach = Number(acc.monthly_reach || 0);
  const prevViews = Number(acc.profile_views || 0);
  const prevPins = Number(acc.total_pins || 0);
  const prevBoards = Number(acc.total_boards || 0);
  const prevFollowers = Number(acc.follower_count || 0);
  const prevFollowing = Number(acc.following_count || 0);

  const prior24h = hist.prior24h || null;
  const baseline7d = hist.baseline7d || null;
  const priorReach = Number(prior24h?.monthly_reach || 0);
  const priorViews = Number(prior24h?.profile_views || 0);
  const baseReach = Number(baseline7d?.monthly_reach || 0);
  const baseViews = Number(baseline7d?.profile_views || 0);

  const monthlyReach = normalizeCeilingMetric(rawReach, prevReach, priorReach, baseReach);
  const profileViews = normalizeCeilingMetric(rawViews, prevViews, priorViews, baseViews);
  if (isDeadZeroOrOneCreator({ monthly_reach: monthlyReach, profile_views: profileViews, is_synced: true })) {
    return { dead: true, deadReason: 'inactive' };
  }

  const totalPins = (rawPins !== null && Number.isFinite(rawPins) && rawPins > 0) ? rawPins : prevPins;
  const totalBoards = (rawBoards !== null && Number.isFinite(rawBoards) && rawBoards > 0) ? rawBoards : prevBoards;
  const followers = rawFollowers > 0 ? rawFollowers : prevFollowers;
  const following = rawFollowing > 0 ? rawFollowing : prevFollowing;

  const deltaReach24h = prior24h ? sanitizeCeilingDelta(monthlyReach, priorReach, rawReach) : 0;
  const deltaViews24h = prior24h ? sanitizeCeilingDelta(profileViews, priorViews, rawViews) : 0;
  const deltaPins24h = (prior24h && totalPins > 0) ? (totalPins - Number(prior24h.total_pins || 0)) : 0;
  const deltaBoards24h = (prior24h && totalBoards > 0) ? (totalBoards - Number(prior24h.total_boards || 0)) : 0;
  const reachDelta7d = baseline7d ? sanitizeCeilingDelta(monthlyReach, baseReach, rawReach) : 0;
  const viewsDelta7d = baseline7d ? sanitizeCeilingDelta(profileViews, baseViews, rawViews) : 0;
  const pinsDelta7d = (baseline7d && totalPins > 0) ? (totalPins - Number(baseline7d.total_pins || 0)) : 0;
  const boardsDelta7d = (baseline7d && totalBoards > 0) ? (totalBoards - Number(baseline7d.total_boards || 0)) : 0;

  const avatarUrl = (res.avatar_url ? sanitizeHttpUrl(String(res.avatar_url), { allowRelative: false }) : null)
    || (acc.avatar_url ? sanitizeHttpUrl(String(acc.avatar_url), { allowRelative: false }) : null)
    || null;
  const displayName = decodeHtmlEntities(res.display_name || acc.display_name || cleanUser) || cleanUser;
  const bio = res.bio != null && String(res.bio).trim() !== ''
    ? decodeHtmlEntities(String(res.bio))
    : (acc.bio || null);
  const websiteUrl = (res.website_url ? sanitizeDestinationUrl(String(res.website_url)) : null)
    || (acc.website_url ? sanitizeDestinationUrl(String(acc.website_url)) : null)
    || null;

  const metaUpdate = {};
  for (const k of SYNC_META_KEYS) {
    if (res[k] !== undefined && res[k] !== null && res[k] !== '') metaUpdate[k] = res[k];
  }
  const prevStatus = String(acc?.metadata?.profile_status || '').trim().toLowerCase();
  const wasRemoved404 = (
    String(acc?.activity_status || '').trim().toLowerCase() === 'removed_404' ||
    prevStatus === 'removed_404' || prevStatus === 'not_found' || prevStatus === 'gone'
  );
  let activityStatus = computeActivityStatus(res.last_pin_save_time);
  if (wasRemoved404) {
    activityStatus = 'active';
    metaUpdate.profile_status = 'active';
    metaUpdate.removed_at = null;
    metaUpdate.http_status = 200;
    metaUpdate.restored_at = new Date().toISOString();
  }

  return {
    dead: false,
    ceilingSuppressed: rawReach === PINTEREST_CEILING_VALUE || rawViews === PINTEREST_CEILING_VALUE,
    record: {
      username: cleanUser,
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
      meta_update: metaUpdate,
      snap_meta: {
        delta_reach_24h: deltaReach24h,
        reach_delta_7d: reachDelta7d,
        delta_views_24h: deltaViews24h,
        views_delta_7d: viewsDelta7d,
        delta_pins_24h: deltaPins24h,
        pins_delta_7d: pinsDelta7d,
        delta_boards_24h: deltaBoards24h,
        boards_delta_7d: boardsDelta7d
      }
    }
  };
}

async function runPlan(sql, cfg) {
  const dueCount = await countDueCreatorMetricsTargets(sql, {
    workspaceId: cfg.workspaceId,
    folderId: cfg.folderId,
    forceAll: cfg.forceRefresh
  });
  const shardCount = computeCreatorMetricsShardCount(dueCount);
  const shards = Array.from({ length: shardCount }, (_, idx) => ({
    worker_index: idx,
    worker_total: shardCount,
    shard_slot: idx + 1
  }));
  const hasDue = dueCount > 0 && shardCount > 0;
  writeGithubOutput({
    has_due: hasDue ? 'true' : 'false',
    due_count: dueCount,
    shard_count: shardCount,
    shards: JSON.stringify(shards)
  });
  console.log(
    `[CreatorProfileMetrics:Plan] mode=${cfg.mode} ws=${cfg.workspaceId ?? 'all'} folder=${cfg.folderId ?? 'all'} ` +
    `trigger=${cfg.triggerSource} force=${cfg.forceRefresh} due=${dueCount} shards=${shardCount} (max=${MAX_CREATOR_METRICS_SHARDS})`
  );
}

async function pruneDeadEntriesWatchlistSafe(sql, deadEntries) {
  if (!Array.isArray(deadEntries) || deadEntries.length === 0) {
    return { deletedCount: 0, protectedCount: 0, deletedHandles: [] };
  }
  const byReason = new Map();
  for (const item of deadEntries) {
    const id = Number(item?.id);
    if (!Number.isInteger(id) || id <= 0) continue;
    const reason = item?.deadReason === 'not_found' ? 'not_found' : 'inactive';
    if (!byReason.has(reason)) byReason.set(reason, new Set());
    byReason.get(reason).add(id);
  }
  let deletedCount = 0;
  let protectedCount = 0;
  const deletedHandles = [];
  for (const [deadReason, idSet] of byReason.entries()) {
    const res = await pruneDeadZeroOneCreators(sql, {
      competitorIds: [...idSet].sort((a, b) => a - b),
      includeUnsynced: true,
      confirmedDead: true,
      deadReason,
      workspaceId: null
    });
    deletedCount += Number(res?.deleted_count || 0);
    protectedCount += Array.isArray(res?.protected_ids) ? res.protected_ids.length : 0;
    if (Array.isArray(res?.deleted_usernames)) {
      for (const username of res.deleted_usernames) {
        if (username) deletedHandles.push({ username, status: deadReason });
      }
    }
  }
  return { deletedCount, protectedCount, deletedHandles };
}

async function runWorker(sql, cfg) {
  const targets = await loadDueCreatorMetricsTargets(sql, {
    workspaceId: cfg.workspaceId,
    folderId: cfg.folderId,
    forceAll: cfg.forceRefresh,
    workerIndex: cfg.workerIndex,
    workerTotal: cfg.workerTotal
  });

  console.log(
    `[CreatorProfileMetrics] Shard ${cfg.workerIndex + 1}/${cfg.workerTotal} ` +
    `(mode=${cfg.mode}, ws=${cfg.workspaceId ?? 'all'}, folder=${cfg.folderId ?? 'all'}, targets=${targets.length}, conc=${cfg.concurrency})`
  );
  if (targets.length === 0) return;

  const existingIds = targets.map((t) => t.id).filter((id) => Number.isInteger(id) && id > 0);
  const historyMap = await loadCreatorHistoryBaselinesBatch(sql, existingIds);

  const sem = new Semaphore(cfg.concurrency);
  const flushSem = new Semaphore(1);
  const buffer = [];
  const deadExisting = [];
  const tombstone404Existing = [];
  const nonBusinessCacheEntries = [];
  const negCacheEntries = [];
  const transientExistingIds = [];
  let hydrated = 0;
  let deadNewSkipped = 0;
  let errors = 0;
  let ceilingGuardHits = 0;
  const BATCH_SIZE = 75;

  const flushChunk = async (chunk) => {
    if (!chunk || chunk.length === 0) return;
    await flushSem.run(async () => {
      hydrated += await upsertCreatorProfileMetricsBatch(sql, chunk);
    });
  };

  const recordNeg = (username, status, ttlSeconds) => negCacheEntries.push({ username, status, ttlSeconds });

  await Promise.allSettled(targets.map((acc) => sem.run(async () => {
    try {
      const res = await fetchUserResource(acc.username, '');
      if (!res?.ok) {
        const rawStatus = Number(res?.httpStatus ?? res?.status ?? 0);
        if (res?.notFound === true || rawStatus === 404 || rawStatus === 410) {
          const httpStatus = rawStatus === 410 ? 410 : 404;
          if (acc.id) {
            tombstone404Existing.push({ id: acc.id, username: acc.username, httpStatus });
          } else {
            deadNewSkipped += 1;
            nonBusinessCacheEntries.push({ handle: acc.username, classification: 'not_found', is_personal_account: false, httpStatus });
            recordNeg(acc.username, 'not_found', CREATOR_PROFILE_NEG_DEAD_TTL_SECONDS);
          }
        } else {
          errors += 1;
          if (acc.id) transientExistingIds.push(acc.id);
          else recordNeg(acc.username, 'transient_error', CREATOR_PROFILE_NEG_TRANSIENT_TTL_SECONDS);
        }
        return;
      }

      if (!acc.id) {
        const classified = classifyFetchedCreatorProfile(res, acc.username);
        if (!classified.eligible) {
          deadNewSkipped += 1;
          if (classified.shouldCache30d) nonBusinessCacheEntries.push(classified);
          recordNeg(acc.username, classified.classification || 'inactive', CREATOR_PROFILE_NEG_DEAD_TTL_SECONDS);
          return;
        }
      }

      const hist = acc.id ? (historyMap.get(acc.id) || {}) : {};
      const built = buildProfileMetricRecord(acc, res, hist);
      if (built.dead) {
        if (acc.id) deadExisting.push({ id: acc.id, username: acc.username, deadReason: 'inactive' });
        else { deadNewSkipped += 1; recordNeg(acc.username, 'inactive', CREATOR_PROFILE_NEG_DEAD_TTL_SECONDS); }
        return;
      }
      if (built.ceilingSuppressed) ceilingGuardHits += 1;
      buffer.push(built.record);
      if (buffer.length >= BATCH_SIZE) {
        await flushChunk(buffer.splice(0, BATCH_SIZE));
      }
    } catch (err) {
      errors += 1;
      if (acc.id) transientExistingIds.push(acc.id);
      else recordNeg(acc.username, 'transient_error', CREATOR_PROFILE_NEG_TRANSIENT_TTL_SECONDS);
      console.warn(
        `[CreatorProfileMetrics] Warning for ${redactCreator(acc.username, { id: acc.id })}:`,
        redactSecrets(err?.message || String(err))
      );
    } finally {
      await sleep(randomJitterMs(100, 220));
    }
  })));

  if (buffer.length > 0) {
    await flushChunk(buffer.splice(0, buffer.length));
  }

  const tombStats = await markCompetitorRemoved404(sql, { entries: tombstone404Existing });
  const pruneStats = await pruneDeadEntriesWatchlistSafe(sql, deadExisting);
  for (const pruned of pruneStats.deletedHandles) {
    recordNeg(pruned.username, pruned.status || 'inactive', CREATOR_PROFILE_NEG_DEAD_TTL_SECONDS);
  }
  const attemptedStamped = await stampCreatorProfileAttemptedBatch(sql, transientExistingIds);
  const nonBizCached = await upsertCreatorNonBusinessCacheBatch(sql, nonBusinessCacheEntries);
  const negCached = await upsertCreatorProfileNegCacheBatch(sql, negCacheEntries);
  console.log(
    `[CreatorProfileMetrics] Done shard ${cfg.workerIndex + 1}/${cfg.workerTotal}: ` +
    `hydrated=${hydrated}, ceilingGuarded=${ceilingGuardHits}, tombstoned404=${tombStats.tombstoned_count}, deadPruned=${pruneStats.deletedCount}, ` +
    `watchlistProtected=${pruneStats.protectedCount}, deadNewSkipped=${deadNewSkipped}, ` +
    `nonBizCached=${nonBizCached}, negCached=${negCached}, attemptedStamped=${attemptedStamped}, errors=${errors}`
  );
}

async function main() {
  loadDotEnvIfPresent();
  const cfg = parseCliArgs(process.argv.slice(2), process.env);
  const dbUrl = process.env.DATABASE_URL;
  if (!dbUrl) {
    throw new Error('DATABASE_URL environment variable is required for creator-profile-metrics.mjs.');
  }
  const poolMax = Math.max(1, Math.min(4, Number.parseInt(process.env.PG_POOL_MAX || '1', 10) || 1));
  const sql = createSqlClient(dbUrl, {
    applicationName: 'pae-creator-profile-metrics',
    max: poolMax
  });
  const lease = startInstaBoxActivityLease('creator-profile-metrics');
  let leaseTimer = null;
  try {
    await Promise.race([
      lease.ready,
      new Promise((resolve) => {
        leaseTimer = setTimeout(resolve, 4000);
        leaseTimer.unref?.();
      })
    ]);
    if (leaseTimer) {
      clearTimeout(leaseTimer);
      leaseTimer = null;
    }
    if (cfg.plan) {
      await runPlan(sql, cfg);
    } else {
      await runWorker(sql, cfg);
    }
  } finally {
    if (leaseTimer) clearTimeout(leaseTimer);
    try {
      await lease.stop();
    } catch (_) {}
    try {
      await closeSafeExternalFetch();
    } catch (_) {}
    try {
      await sql.end({ timeout: 5 });
    } catch (_) {}
  }
}

main().catch((err) => {
  console.error('[CreatorProfileMetrics] Fatal:', redactSecrets(err?.message || String(err)));
  process.exit(1);
});
