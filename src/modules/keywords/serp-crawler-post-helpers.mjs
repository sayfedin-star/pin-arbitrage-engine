/**
 * src/modules/keywords/serp-crawler-post-helpers.mjs
 *
 * Pure payload partitioning, ingest/history/newborn batch builders, and atomic
 * transaction runner extracted from `serp-crawler-post.mjs`.
 */

import { extractImageSignature } from '../../domain/normalizers.mjs';
import { isPinTombstoned } from '../../lib/live-pin-sql.mjs';

export function partitionSerpCrawlPayload({
  preparedPins = [],
  guestIngestPins = [],
  resolvedGuestPins = [],
  hubSerpPayload = [],
  topPin = null
} = {}) {
  const safePrepared = Array.isArray(preparedPins) ? preparedPins : [];
  const safeGuestIngest = Array.isArray(guestIngestPins) ? guestIngestPins : [];
  const safeResolvedGuest = Array.isArray(resolvedGuestPins) ? resolvedGuestPins : [];
  const safeHub = Array.isArray(hubSerpPayload) ? hubSerpPayload : [];

  const deletedPinEntryById = new Map();
  for (const p of [...safePrepared, ...safeGuestIngest, ...safeResolvedGuest]) {
    const pid = String(p?.pin_id || '').trim();
    if (!pid || !isPinTombstoned(p)) continue;
    if (!deletedPinEntryById.has(pid)) deletedPinEntryById.set(pid, p);
  }

  const deletedPinIds = Array.from(deletedPinEntryById.keys()).sort((a, b) => a.localeCompare(b));
  const notTombstoned = (r) => !deletedPinEntryById.has(String(r?.pin_id || '').trim());
  const livePreparedPins = safePrepared.filter(notTombstoned);
  const liveGuestIngestPins = safeGuestIngest.filter(notTombstoned);
  const liveResolvedGuestPins = safeResolvedGuest.filter(notTombstoned);
  const liveHubSerpPayload = safeHub.filter(notTombstoned);

  let effectiveTopPin = topPin;
  if (topPin && deletedPinEntryById.has(String(topPin.pinId || ''))) {
    const fp = livePreparedPins.find((p) => p?.image_url);
    effectiveTopPin = fp ? { pinId: fp.pin_id, title: fp.title || '', imageUrl: fp.image_url } : null;
  }

  return {
    deletedPinEntryById,
    deletedPinIds,
    livePreparedPins,
    liveGuestIngestPins,
    liveResolvedGuestPins,
    liveHubSerpPayload,
    effectiveTopPin
  };
}

export function buildPinsToIngestBatch({
  kid,
  livePreparedPins = [],
  liveGuestIngestPins = [],
  liveResolvedGuestPins = [],
  droppedOutList = [],
  immediateMap = new Map(),
  globalSavesMap = new Map(),
  authPassRan = false,
  guestPassRan = false,
  isSuspectedIncompleteCrawl = false,
  skipTopEnrich = false
} = {}) {
  const resolvedGuestIdSet = new Set(
    liveResolvedGuestPins.map((gp) => String(gp?.pin_id || '').trim()).filter(Boolean)
  );
  const pinsToIngestById = new Map();
  if (authPassRan && !isSuspectedIncompleteCrawl && (livePreparedPins.length > 0 || droppedOutList.length > 0)) {
    for (const p of livePreparedPins) {
      const pid = String(p.pin_id || '');
      if (!pid) continue;
      const isExistingPin = immediateMap.has(pid) || globalSavesMap.has(pid);
      if (skipTopEnrich && isExistingPin && !p.was_live_scraped && !p.metadata?.is_deep_hydrated) continue;
      pinsToIngestById.set(pid, { ...p, keyword_id: kid, is_displaced: false });
    }
  } else if (guestPassRan && resolvedGuestIdSet.size > 0 && livePreparedPins.length > 0) {
    // Incomplete/skipped Auth write safety: still guarantee UMP existence for Tier-1 resolved Guest pins
    for (const p of livePreparedPins) {
      const pid = String(p.pin_id || '');
      if (!pid || !resolvedGuestIdSet.has(pid)) continue;
      pinsToIngestById.set(pid, { ...p, keyword_id: kid, is_displaced: false });
    }
  }
  if (guestPassRan && liveGuestIngestPins.length > 0) {
    for (const gp of liveGuestIngestPins) {
      const pid = String(gp?.pin_id || '');
      if (!pid || pinsToIngestById.has(pid)) continue;
      pinsToIngestById.set(pid, { ...gp, keyword_id: kid, is_displaced: false });
    }
  }
  return Array.from(pinsToIngestById.values()).sort((a, b) => a.pin_id.localeCompare(b.pin_id));
}

export function buildDailyHistoryRows({
  effectiveWorkspaceId,
  kid,
  authPassRan = false,
  guestPassRan = false,
  isSuspectedIncompleteCrawl = false,
  livePreparedPins = [],
  liveResolvedGuestPins = [],
  unresolvedGuestPins = []
} = {}) {
  const dailyHistoryByKey = new Map();
  if (authPassRan && !isSuspectedIncompleteCrawl) {
    for (const p of livePreparedPins) {
      const pid = String(p?.pin_id || '').trim();
      const aRank = Number(p?.rank_position);
      if (!pid || !Number.isInteger(aRank) || aRank < 1) continue;
      dailyHistoryByKey.set(pid, {
        workspace_id: effectiveWorkspaceId, keyword_id: kid, pin_id: pid,
        image_signature: extractImageSignature(p), auth_rank: aRank, guest_rank: null
      });
    }
  }
  if (guestPassRan) {
    for (const gp of liveResolvedGuestPins) {
      const pid = String(gp?.pin_id || '').trim();
      const gRank = Number(gp?.guest_rank_position);
      if (!pid || !Number.isInteger(gRank) || gRank < 1) continue;
      const existing = dailyHistoryByKey.get(pid);
      if (existing) existing.guest_rank = existing.guest_rank == null ? gRank : Math.min(existing.guest_rank, gRank);
      else dailyHistoryByKey.set(pid, {
        workspace_id: effectiveWorkspaceId, keyword_id: kid, pin_id: pid,
        image_signature: extractImageSignature(gp), auth_rank: null, guest_rank: gRank
      });
    }
    for (const ug of unresolvedGuestPins) {
      const sig = String(ug?.image_signature || '').trim().toLowerCase();
      const gRank = Number(ug?.guest_rank_position);
      if (!/^[0-9a-f]{32}$/.test(sig) || !Number.isInteger(gRank) || gRank < 1) continue;
      const key = `sig:${sig}`;
      const existing = dailyHistoryByKey.get(key);
      if (existing) existing.guest_rank = Math.min(existing.guest_rank, gRank);
      else dailyHistoryByKey.set(key, {
        workspace_id: effectiveWorkspaceId, keyword_id: kid, pin_id: null,
        image_signature: sig, auth_rank: null, guest_rank: gRank
      });
    }
  }
  return Array.from(dailyHistoryByKey.values());
}

export function buildNewbornAndCreatorPayloads({ livePreparedPins = [], liveGuestIngestPins = [] } = {}) {
  const newbornCandidatePool = [];
  const seenNewbornPids = new Set();
  for (const p of [...livePreparedPins, ...liveGuestIngestPins]) {
    const pid = String(p?.pin_id || '').trim();
    if (!pid || seenNewbornPids.has(pid) || isPinTombstoned(p)) continue;
    seenNewbornPids.add(pid);
    newbornCandidatePool.push(p);
  }
  const creatorItems = newbornCandidatePool
    .map((p) => ({
      pin_id: p.pin_id,
      creator_username: p.creator_username || p.metadata?.pinner?.username || '',
      origin_creator_username: p.origin_creator_username || '',
      pinner_username: p.pinner_username || p.metadata?.pinner?.username || ''
    }))
    .filter((it) => it.creator_username || it.origin_creator_username || it.pinner_username);
  return { newbornCandidatePool, creatorItems };
}

export async function executeSerpTxBatch(sql, txBatch) {
  if (typeof sql.transaction === 'function') {
    const isLazyRequired = Boolean(sql.__atomicBuilderWrapped || typeof sql.begin === 'function' || (sql.options && sql.options.max !== undefined));
    const txPayload = isLazyRequired
      ? txBatch.map((b) => (typeof b === 'function' ? b : () => b))
      : txBatch.map((b) => (typeof b === 'function' ? b(sql) : b));
    await sql.transaction(txPayload);
  } else if (typeof sql.begin === 'function') {
    await sql.begin(async (tx) => {
      for (const builder of txBatch) await builder(tx);
    });
  } else {
    for (const builder of txBatch) await builder(sql);
  }
}
