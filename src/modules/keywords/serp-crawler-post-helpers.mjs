/**
 * src/modules/keywords/serp-crawler-post-helpers.mjs
 *
 * Pure payload partitioning, ingest/history/newborn batch builders, and atomic
 * transaction runner extracted from `serp-crawler-post.mjs`.
 */

import { runInRetryableTx, withDbRetry } from '../../db/client.mjs';
import { extractImageSignature } from '../../domain/normalizers.mjs';
import { IMAGE_SIG_RE } from '../../domain/pin-intelligence-domain.mjs';
import {
  stripPgNulAndLoneSurrogates,
  clampPgVarchar,
  clampPgSmallInt,
  clampPgInt4,
  clampPgBigInt
} from '../../domain/pg-payload-guards.mjs';
import { isPinTombstoned } from '../../lib/live-pin-sql.mjs';

const SNOWFLAKE_PIN_ID_RE = /^[0-9]{10,30}$/;

function parsePositiveRank(val, clampFn) {
  if (typeof val !== 'number' && (typeof val !== 'string' || val.trim() === '')) return null;
  const n = Number(val);
  return Number.isInteger(n) && n >= 1 ? clampFn(n, { fallback: null, min: 1 }) : null;
}

function resolvePinSigHelper(p) {
  const raw = String(p?.image_signature || '').trim().toLowerCase();
  if (IMAGE_SIG_RE.test(raw)) return raw;
  const sig = extractImageSignature(p, p?.image_url || '') || (p?.raw_item ? extractImageSignature(p.raw_item, p?.image_url || '') : null);
  return sig && IMAGE_SIG_RE.test(sig) ? sig.toLowerCase() : null;
}

export function buildPromoPinsPayload({
  pinsToIngest = [],
  livePreparedPins = [],
  liveGuestIngestPins = [],
  liveResolvedGuestPins = []
} = {}) {
  const promoPinsById = new Map();
  const primarySourcePids = new Set();
  for (const p of [...pinsToIngest, ...livePreparedPins, ...liveGuestIngestPins]) {
    const pid = String(p?.pin_id || '').trim();
    if (!SNOWFLAKE_PIN_ID_RE.test(pid)) continue;
    primarySourcePids.add(pid);
    if (promoPinsById.has(pid)) continue;
    const sig = resolvePinSigHelper(p);
    if (sig) promoPinsById.set(pid, { ...p, pin_id: pid, image_signature: sig });
  }
  for (const gp of liveResolvedGuestPins) {
    const pid = String(gp?.pin_id || '').trim();
    if (!SNOWFLAKE_PIN_ID_RE.test(pid) || primarySourcePids.has(pid) || promoPinsById.has(pid)) continue;
    const sig = resolvePinSigHelper(gp);
    if (sig) promoPinsById.set(pid, { ...gp, pin_id: pid, image_signature: sig });
  }
  return Array.from(promoPinsById.values()).sort((a, b) => a.pin_id.localeCompare(b.pin_id));
}

export function hasFreshLiveMetrics(pin) {
  return Boolean(pin?.was_live_scraped);
}

export function deduplicateAuthSerpPayload(hubSerpPayload = []) {
  const dedupAuthPayload = [];
  const seenPids = new Set();
  const seenAuthRanks = new Set();
  for (const r of (Array.isArray(hubSerpPayload) ? hubSerpPayload : [])) {
    if (isPinTombstoned(r)) continue;
    const pid = String(r?.pin_id || '').trim();
    const aRank = parsePositiveRank(r?.rank_position, clampPgSmallInt);
    if (!pid || aRank === null) continue;
    if (seenPids.has(pid) || seenAuthRanks.has(aRank)) continue;
    seenPids.add(pid);
    seenAuthRanks.add(aRank);
    dedupAuthPayload.push({
      pin_id: pid,
      rank_position: aRank,
      prev_rank_position: parsePositiveRank(r?.prev_rank_position, clampPgInt4),
      crawled_at: r?.crawled_at || null
    });
  }
  dedupAuthPayload.sort((a, b) => a.pin_id.localeCompare(b.pin_id));
  return dedupAuthPayload;
}

/**
 * Shared Guest Dual-SERP deduplicator used by BOTH `persistGuestSerpAndUnresolvedTx`
 * and `buildDailyHistoryRows`: processes `resolvedGuestPins` first (claiming `pin_id`,
 * `guest_rank_position`, and `image_signature`) so resolved `pin_id` strictly wins over
 * unresolved `image_signature` across both tables.
 */
export function deduplicateGuestSerpPins({ resolvedGuestPins = [], unresolvedGuestPins = [] } = {}) {
  const dedupResolved = [];
  const dedupUnresolved = [];
  const seenPids = new Set();
  const seenGuestRanks = new Set();
  const resolvedSigs = new Set();
  const seenSigs = new Set();

  for (const p of (Array.isArray(resolvedGuestPins) ? resolvedGuestPins : [])) {
    if (isPinTombstoned(p)) continue;
    const pid = String(p?.pin_id || '').trim();
    const gRank = parsePositiveRank(p?.guest_rank_position, clampPgSmallInt);
    if (!pid || gRank === null) continue;
    if (seenPids.has(pid) || seenGuestRanks.has(gRank)) continue;
    seenPids.add(pid);
    seenGuestRanks.add(gRank);
    const sig = extractImageSignature(p) || extractImageSignature(p?.raw_item) || null;
    if (sig && IMAGE_SIG_RE.test(sig)) resolvedSigs.add(sig);
    dedupResolved.push({ pin_id: pid, guest_rank_position: gRank, image_signature: sig });
  }

  for (const u of (Array.isArray(unresolvedGuestPins) ? unresolvedGuestPins : [])) {
    const rawSig = String(u?.image_signature || extractImageSignature(u) || '').trim().toLowerCase();
    const gRank = parsePositiveRank(u?.guest_rank_position, clampPgSmallInt);
    if (!IMAGE_SIG_RE.test(rawSig) || gRank === null) continue;
    if (resolvedSigs.has(rawSig) || seenSigs.has(rawSig) || seenGuestRanks.has(gRank)) continue;
    seenSigs.add(rawSig);
    seenGuestRanks.add(gRank);
    dedupUnresolved.push({
      image_signature: rawSig,
      guest_rank_position: gRank,
      title: u.title != null ? (stripPgNulAndLoneSurrogates(u.title) || null) : null,
      domain: u.domain != null ? (clampPgVarchar(u.domain, 256, { trim: true }) || null) : null,
      clean_domain: u.clean_domain != null ? (clampPgVarchar(u.clean_domain, 256, { trim: true }) || null) : null,
      destination_url: u.destination_url != null ? (stripPgNulAndLoneSurrogates(u.destination_url) || null) : null,
      image_url: u.image_url != null ? (stripPgNulAndLoneSurrogates(u.image_url) || null) : null,
      creator_username: u.creator_username != null ? (clampPgVarchar(u.creator_username, 128, { trim: true }) || null) : null,
      board_name: u.board_name != null ? (stripPgNulAndLoneSurrogates(u.board_name) || null) : null,
      save_count: clampPgBigInt(u.save_count, { fallback: null, min: 0 }),
      repin_count: clampPgBigInt(u.repin_count, { fallback: null, min: 0 }),
      dominant_color: clampPgVarchar(u.dominant_color, 32, { trim: true }) || '#888888'
    });
  }

  dedupResolved.sort((a, b) => a.pin_id.localeCompare(b.pin_id));
  dedupUnresolved.sort((a, b) => a.image_signature.localeCompare(b.image_signature));
  return {
    dedupResolved,
    dedupUnresolved,
    resolvedSigs: Array.from(resolvedSigs).sort(),
    totalLiveGuestObserved: dedupResolved.length + dedupUnresolved.length
  };
}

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
  immediateMap = new Map(),
  globalSavesMap = new Map(),
  masterCacheMap = new Map(),
  authPassRan = false,
  guestPassRan = false,
  skipTopEnrich = false
} = {}) {
  const isKnownExistingUmp = (pid) => Boolean(
    immediateMap?.has?.(pid) || globalSavesMap?.has?.(pid) || masterCacheMap?.has?.(pid)
  );
  const resolvedGuestIdSet = new Set(
    liveResolvedGuestPins.map((gp) => String(gp?.pin_id || '').trim()).filter(Boolean)
  );
  const pinsToIngestById = new Map();
  if (livePreparedPins.length > 0 && (authPassRan || (guestPassRan && resolvedGuestIdSet.size > 0))) {
    for (const p of livePreparedPins) {
      const pid = String(p?.pin_id || '').trim();
      if (!pid) continue;
      const neededForGuest = guestPassRan && resolvedGuestIdSet.has(pid);
      if (!authPassRan && !neededForGuest) continue;
      if (skipTopEnrich && isKnownExistingUmp(pid) && !hasFreshLiveMetrics(p)) continue;
      const stubFlags = skipTopEnrich && !hasFreshLiveMetrics(p) ? { is_hydrated: false, was_live_scraped: false } : {};
      pinsToIngestById.set(pid, { ...p, ...stubFlags, keyword_id: kid, is_displaced: false });
    }
  }
  if (guestPassRan && liveGuestIngestPins.length > 0) {
    for (const gp of liveGuestIngestPins) {
      const pid = String(gp?.pin_id || '').trim();
      if (!pid || pinsToIngestById.has(pid)) continue;
      if (skipTopEnrich && isKnownExistingUmp(pid) && !hasFreshLiveMetrics(gp)) continue;
      const stubFlags = skipTopEnrich && !hasFreshLiveMetrics(gp) ? { is_hydrated: false, was_live_scraped: false } : {};
      pinsToIngestById.set(pid, { ...gp, ...stubFlags, keyword_id: kid, is_displaced: false });
    }
  }
  return Array.from(pinsToIngestById.values()).sort((a, b) => a.pin_id.localeCompare(b.pin_id));
}

export function buildDailyHistoryRows({
  effectiveWorkspaceId,
  kid,
  canCommitAuthSerp = undefined,
  canCommitGuestSerp = undefined,
  authPassRan = false,
  guestPassRan = false,
  isSuspectedIncompleteCrawl = false,
  guestIncomplete = false,
  livePreparedPins = [],
  dedupAuthPayload = null,
  liveResolvedGuestPins = [],
  unresolvedGuestPins = []
} = {}) {
  const emitAuth = canCommitAuthSerp !== undefined
    ? Boolean(canCommitAuthSerp)
    : Boolean(authPassRan && !isSuspectedIncompleteCrawl);
  const emitGuest = canCommitGuestSerp !== undefined
    ? Boolean(canCommitGuestSerp)
    : Boolean(guestPassRan && !guestIncomplete);

  const dailyHistoryByKey = new Map();
  if (emitAuth) {
    const preparedById = new Map();
    for (const p of (Array.isArray(livePreparedPins) ? livePreparedPins : [])) {
      const pid = String(p?.pin_id || '').trim();
      if (pid && !preparedById.has(pid)) preparedById.set(pid, p);
    }
    const authRows = Array.isArray(dedupAuthPayload)
      ? dedupAuthPayload
      : deduplicateAuthSerpPayload(livePreparedPins);
    for (const r of authRows) {
      const pid = String(r?.pin_id || '').trim();
      const aRank = parsePositiveRank(r?.rank_position, clampPgSmallInt);
      if (!pid || aRank === null) continue;
      const srcPin = preparedById.get(pid) || r;
      dailyHistoryByKey.set(pid, {
        workspace_id: effectiveWorkspaceId, keyword_id: kid, pin_id: pid,
        image_signature: extractImageSignature(srcPin), auth_rank: aRank, guest_rank: null
      });
    }
  }
  if (emitGuest) {
    const { dedupResolved, dedupUnresolved } = deduplicateGuestSerpPins({
      resolvedGuestPins: liveResolvedGuestPins,
      unresolvedGuestPins
    });
    for (const gp of dedupResolved) {
      const existing = dailyHistoryByKey.get(gp.pin_id);
      if (existing) {
        existing.guest_rank = existing.guest_rank == null ? gp.guest_rank_position : Math.min(existing.guest_rank, gp.guest_rank_position);
        existing.image_signature = existing.image_signature || gp.image_signature || null;
      } else {
        dailyHistoryByKey.set(gp.pin_id, {
          workspace_id: effectiveWorkspaceId, keyword_id: kid, pin_id: gp.pin_id,
          image_signature: gp.image_signature || null, auth_rank: null, guest_rank: gp.guest_rank_position
        });
      }
    }
    for (const ug of dedupUnresolved) {
      const key = `sig:${ug.image_signature}`;
      dailyHistoryByKey.set(key, {
        workspace_id: effectiveWorkspaceId, keyword_id: kid, pin_id: null,
        image_signature: ug.image_signature, auth_rank: null, guest_rank: ug.guest_rank_position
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

export async function executeSerpTxBatch(sql, txBatch, retryOptions = {}) {
  if (!Array.isArray(txBatch) || txBatch.length === 0) return {};
  const runBuilders = async (db) => {
    const attemptState = {};
    for (const builder of txBatch) {
      await (typeof builder === 'function' ? builder(db, attemptState) : builder);
    }
    return attemptState;
  };
  if (typeof sql?.begin === 'function') {
    return await runInRetryableTx(sql, runBuilders, retryOptions);
  }
  if (typeof sql?.transaction === 'function') {
    const isLazyRequired = Boolean(sql.__atomicBuilderWrapped || (sql.options && sql.options.max !== undefined));
    return await withDbRetry(async () => {
      const attemptState = {};
      const txPayload = isLazyRequired
        ? txBatch.map((b) => (typeof b === 'function' ? (tx) => b(tx, attemptState) : () => b))
        : txBatch.map((b) => (typeof b === 'function' ? b(sql, attemptState) : b));
      await sql.transaction(txPayload);
      return attemptState;
    }, {
      maxRetries: 4,
      baseDelayMs: 120,
      maxDelayMs: 2500,
      retryOnLockConflict: true,
      fullJitter: true,
      ...retryOptions
    });
  }
  if (sql && typeof sql.savepoint === 'function') {
    return await runBuilders(sql);
  }
  return await withDbRetry(() => runBuilders(sql), {
    maxRetries: 4,
    baseDelayMs: 120,
    maxDelayMs: 2500,
    retryOnLockConflict: true,
    fullJitter: true,
    ...retryOptions
  });
}
