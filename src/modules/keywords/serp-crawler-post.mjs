/**
 * src/modules/keywords/serp-crawler-post.mjs
 *
 * Atomic Dual-SERP transaction persistence (`universal_master_pins`, `keyword_serp_positions`
 * Auth + Guest + Displaced Vault, `keyword_serp_guest_unresolved`, `keyword_serp_promoted_pins`,
 * `keyword_expansions` `serp_capsule`, Zero-Cost Daily Page-1 Newborn Catch with permanent Dismiss skip,
 * and `auto_serp` Creator Tracked Pins enrollment) (`< 400 LOC`).
 */

import { jsonbParam, runInRetryableTx, runInSavepoint, isRetryablePgLockError } from '../../db/client.mjs';
import { fragSqlAdapter } from '../../lib/sql-fragments.mjs';
import { isFatalPgSqlError } from '../../db/retry.mjs';
import { redactSecrets } from '../../http/security-and-response.mjs';
import { redactKeyword } from '../../lib/ci-redaction.mjs';
import { liveMasterPinPredicateSql } from '../../lib/live-pin-sql.mjs';
import { IMAGE_SIG_RE } from '../../domain/pin-intelligence-domain.mjs';
import { extractImageSignature } from '../../domain/normalizers.mjs';
import { stripPgNulAndLoneSurrogates, clampPgVarchar } from '../../domain/pg-payload-guards.mjs';
import { ingestPinsBatch } from '../pins/repository.mjs';
import { promoteUnresolvedGuestPinsBatch, upsertSerpDailyHistoryBatch } from '../pins/batch-writer-joins.mjs';
import { tombstoneMasterPins } from '../pins/tombstone.mjs';
import { autoEnrollCreatorTrackedPinsBatch } from '../creators/tracked-pins-repo.mjs';
import { persistSearchRankedGuides } from './expansion-engine.mjs';
import {
  buildVacuumScoreExprSql,
  evictAbsentSerpSideTx,
  tombstoneDisplacedPinsTx
} from './serp-eviction-ssot.mjs';
import { persistGuestSerpAndUnresolvedTx } from './serp-guest-store.mjs';
import { persistSerpPromotedPinsTx } from './serp-promoted-store.mjs';
import { stageSerpNewbornDualCapture } from './serp-newborn-capture.mjs';
import {
  hasFreshLiveMetrics,
  partitionSerpCrawlPayload,
  deduplicateAuthSerpPayload,
  deduplicateGuestSerpPins,
  buildPinsToIngestBatch,
  buildPromoPinsPayload,
  buildDailyHistoryRows,
  buildNewbornAndCreatorPayloads,
  executeSerpTxBatch
} from './serp-crawler-post-helpers.mjs';

const SNOWFLAKE_PIN_ID_RE = /^[0-9]{10,30}$/;
const resolvePinSig = (p) => {
  const raw = String(p?.image_signature || '').trim().toLowerCase();
  if (IMAGE_SIG_RE.test(raw)) return raw;
  const sig = extractImageSignature(p, p?.image_url || '') || (p?.raw_item ? extractImageSignature(p.raw_item, p?.image_url || '') : null);
  return sig && IMAGE_SIG_RE.test(sig) ? sig.toLowerCase() : null;
};

function buildMergedSignatureToPinId({ authSignatureDict, signatureToPinId, pinGroups }) {
  const merged = new Map();
  if (authSignatureDict instanceof Map) {
    for (const [rawSig, val] of authSignatureDict.entries()) {
      const sig = String(rawSig || '').trim().toLowerCase();
      if (!IMAGE_SIG_RE.test(sig)) continue;
      const best = (Array.isArray(val) ? val : [val])
        .map((e) => (typeof e === 'string' ? { pin_id: e, save_count: -1 } : { pin_id: String(e?.pin_id || '').trim(), save_count: Number(e?.save_count ?? -1) }))
        .filter((e) => SNOWFLAKE_PIN_ID_RE.test(e.pin_id))
        .sort((a, b) => (b.save_count - a.save_count) || a.pin_id.localeCompare(b.pin_id))[0];
      if (best) merged.set(sig, best.pin_id);
    }
  }
  for (const group of pinGroups) {
    for (const p of (Array.isArray(group) ? group : [])) {
      const pid = String(p?.pin_id || '').trim();
      const sig = SNOWFLAKE_PIN_ID_RE.test(pid) ? resolvePinSig(p) : null;
      if (sig && !merged.has(sig)) merged.set(sig, pid);
    }
  }
  if (signatureToPinId instanceof Map) {
    for (const [rawSig, rawPid] of signatureToPinId.entries()) {
      const sig = String(rawSig || '').trim().toLowerCase();
      const pid = String(rawPid || '').trim();
      if (IMAGE_SIG_RE.test(sig) && SNOWFLAKE_PIN_ID_RE.test(pid)) merged.set(sig, pid);
    }
  }
  return merged;
}

/**
 * Executes the atomic Dual-SERP persistence transaction:
 * 1. `ingestPinsBatch` (`universal_master_pins` + `pins_daily_metrics` + unresolved guest auto-promotion)
 * 2. Auth `keyword_serp_positions` upsert + Auth Displaced Vault eviction (only displaced when Guest slot is also NULL)
 * 3. Guest `keyword_serp_positions` + `keyword_serp_guest_unresolved` upsert & Guest Displaced Vault eviction
 * 4. `keyword_serp_promoted_pins` upsert + unseen deactivation
 * 5. `keyword_expansions` (`serp_capsule`, merged Auth + Guest Search Bubbles)
 * 6. Zero-Cost Daily Page-1 Newborn Catch (strictly gated on Newborn-enabled campaigns)
 * 7. `autoEnrollCreatorTrackedPinsBatch` (`auto_serp`)
 * 8. `workspace_keywords` Dual-SERP timestamps, status & lease update
 */
export async function persistSerpTransaction(sql, {
  kid, effectiveWorkspaceId, folderId = null, keywordRow,
  preparedPins = [], preparedGuides = [], capsuleMode = 'smart_compound', hubSerpPayload = [],
  immediateMap = new Map(), globalSavesMap = new Map(), masterCacheMap = new Map(),
  isSuspectedIncompleteCrawl = false, minRequiredForEviction = 1, expectedCount = 25, priorActiveCount = 0,
  authPassRan = false, guestPassRan = false, guestIncomplete = false, guestMinRequiredForEviction = 1,
  authMaxObservedRank = null, authCutoffTruncated = false, guestMaxObservedRank = null, guestCutoffTruncated = false,
  capturePromotedAds = undefined,
  resolvedGuestPins = [], unresolvedGuestPins = [], guestIngestPins = [],
  authPromoted = [], guestPromoted = [], signatureToPinId = null, authSignatureDict = null,
  newbornCaptureEnabled = true, newbornFolderId = null, topPin = null,
  lastCrawledAtVal = null, lastAuthCrawledAtVal = null, lastGuestCrawledAtVal = null,
  crawlStatus = 'ok', skipLeaseRelease = false, effectiveToken,
  updatedMetadata = {}, skipTopEnrich = false, appSettings = {}
}) {
  const txBatch = [(db) => db`SET CONSTRAINTS uq_ksp_auth_rank, uq_ksp_guest_rank, uq_ksgu_guest_rank DEFERRED;`];

  const { deletedPinEntryById, deletedPinIds, livePreparedPins, liveGuestIngestPins, liveResolvedGuestPins, liveHubSerpPayload, effectiveTopPin } =
    partitionSerpCrawlPayload({ preparedPins, guestIngestPins, resolvedGuestPins, hubSerpPayload, topPin });

  const dedupAuthPayload = deduplicateAuthSerpPayload(liveHubSerpPayload);
  const { totalLiveGuestObserved } = deduplicateGuestSerpPins({ resolvedGuestPins: liveResolvedGuestPins, unresolvedGuestPins });
  const effectiveAuthMin = authCutoffTruncated ? Math.min(minRequiredForEviction, 5) : minRequiredForEviction;
  const effectiveGuestMin = guestCutoffTruncated ? Math.min(guestMinRequiredForEviction, 5) : guestMinRequiredForEviction;
  const canCommitAuthSerp = Boolean(authPassRan && !isSuspectedIncompleteCrawl && dedupAuthPayload.length >= effectiveAuthMin);
  const canCommitGuestSerp = Boolean(guestPassRan && !guestIncomplete && totalLiveGuestObserved >= effectiveGuestMin);

  const pinsToIngest = buildPinsToIngestBatch({
    kid, livePreparedPins, liveGuestIngestPins, liveResolvedGuestPins,
    immediateMap, globalSavesMap, masterCacheMap, authPassRan, guestPassRan, skipTopEnrich
  });
  const liveUpdatePins = skipTopEnrich ? pinsToIngest.filter((p) => hasFreshLiveMetrics(p)) : pinsToIngest;
  const stubPinsToEnsure = skipTopEnrich
    ? pinsToIngest.filter((p) => !hasFreshLiveMetrics(p)).map((p) => ({ ...p, is_hydrated: false, was_live_scraped: false }))
    : [];
  const isAlreadyInTx = Boolean(sql && typeof sql.begin !== 'function' && typeof sql.savepoint === 'function');

  // Step A: Pre-transaction short UMP writes so global UMP row locks are NEVER held across keyword SERP work.
  if (stubPinsToEnsure.length > 0) {
    await ingestPinsBatch(sql, stubPinsToEnsure, {
      pillar: 'keyword', inTransaction: isAlreadyInTx, skipSerpUpsert: true, skipGuestPromotion: true, insertMissingOnly: true
    });
  }
  if (liveUpdatePins.length > 0) {
    await ingestPinsBatch(sql, liveUpdatePins, {
      pillar: 'keyword', inTransaction: isAlreadyInTx, skipSerpUpsert: true, skipGuestPromotion: true
    });
  }

  // Rule A/B: Stamp canonical tombstone + clear all 8 live velocities ONLY on already-cataloged UMP rows
  // (never mint ghost 0-save UMP rows for uncataloged 404 pins) and displace active SERP rows into Vault.
  if (deletedPinIds.length > 0) {
    const tombstoneEntries = deletedPinIds.map((pid) => deletedPinEntryById.get(pid));
    await runInRetryableTx(sql, (tx) => tombstoneMasterPins(tx, tombstoneEntries, {
      inTransaction: true,
      displaceSerp: true
    }));
  }

  // Global lock hierarchy: ksgu -> ksp -> ksdh -> kspp (PK ASC) prevents AB/BA 40P01 with cross-keyword promotion.
  if (canCommitAuthSerp || canCommitGuestSerp) {
    txBatch.push((db) => db`
      SELECT image_signature FROM keyword_serp_guest_unresolved
      WHERE workspace_id = ${effectiveWorkspaceId} AND keyword_id = ${kid}
      ORDER BY image_signature ASC FOR UPDATE;
    `);
  }

  if (canCommitAuthSerp) {
    const activeAuthPinIds = dedupAuthPayload.map((p) => p.pin_id);
    txBatch.push((db) => db`
      INSERT INTO keyword_serp_positions (
        workspace_id, keyword_id, pin_id, rank_position, prev_rank_position,
        best_auth_rank, best_auth_rank_at,
        is_displaced, last_known_rank, auth_last_seen_at, crawled_at, updated_at
      )
      SELECT
        ${effectiveWorkspaceId}, ${kid}, u.pin_id, u.rank_position, u.prev_rank_position,
        u.rank_position, COALESCE(u.crawled_at::timestamptz, NOW()),
        FALSE, u.rank_position, COALESCE(u.crawled_at::timestamptz, NOW()), COALESCE(u.crawled_at::timestamptz, NOW()), NOW()
      FROM jsonb_to_recordset(${jsonbParam(db, dedupAuthPayload)}) AS u(
        pin_id text, rank_position int, prev_rank_position int, crawled_at text
      )
      WHERE EXISTS (SELECT 1 FROM universal_master_pins ump WHERE ump.pin_id = u.pin_id AND ${liveMasterPinPredicateSql(db, 'ump')})
      AND NOT EXISTS (
        SELECT 1 FROM keyword_ignored_pins kip
        WHERE kip.workspace_id = ${effectiveWorkspaceId}
          AND kip.keyword_id = ${kid}
          AND kip.pin_id = u.pin_id
      )
      ORDER BY u.pin_id ASC
      ON CONFLICT (workspace_id, keyword_id, pin_id) DO UPDATE SET
        prev_rank_position = CASE
          WHEN keyword_serp_positions.rank_position IS NOT NULL
            AND (
              keyword_serp_positions.auth_last_seen_at IS NULL
              OR (keyword_serp_positions.auth_last_seen_at AT TIME ZONE 'UTC')::date < (NOW() AT TIME ZONE 'UTC')::date
            )
          THEN keyword_serp_positions.rank_position
          ELSE keyword_serp_positions.prev_rank_position
        END,
        rank_position = EXCLUDED.rank_position,
        best_auth_rank = CASE
          WHEN keyword_serp_positions.best_auth_rank IS NULL THEN EXCLUDED.best_auth_rank
          ELSE LEAST(keyword_serp_positions.best_auth_rank, EXCLUDED.best_auth_rank)
        END,
        best_auth_rank_at = CASE
          WHEN keyword_serp_positions.best_auth_rank IS NULL OR EXCLUDED.best_auth_rank < keyword_serp_positions.best_auth_rank
          THEN COALESCE(EXCLUDED.crawled_at, NOW())
          ELSE keyword_serp_positions.best_auth_rank_at
        END,
        missed_auth_days = 0,
        auth_last_miss_date = NULL,
        is_displaced = FALSE,
        displaced_date = NULL,
        last_known_rank = EXCLUDED.rank_position,
        auth_last_seen_at = COALESCE(EXCLUDED.crawled_at, NOW()),
        crawled_at = COALESCE(EXCLUDED.crawled_at, keyword_serp_positions.crawled_at),
        updated_at = NOW();
    `);

    txBatch.push((db) => evictAbsentSerpSideTx(db, {
      side: 'auth',
      workspaceId: effectiveWorkspaceId,
      keywordId: kid,
      activePinIds: activeAuthPinIds,
      maxObservedRank: authMaxObservedRank,
      cutoffTruncated: authCutoffTruncated,
      vacuumScoreExprSql: buildVacuumScoreExprSql(fragSqlAdapter, { side: 'auth' })
    }));
  } else if (authPassRan && dedupAuthPayload.length > 0) {
    console.warn(`[SERP Guard] Auth crawl returned only ${dedupAuthPayload.length} pins for ${redactKeyword(keywordRow.keyword, { id: kid })} (Dynamic Threshold: ${minRequiredForEviction}, Expected: ${expectedCount}, Prior Active: ${priorActiveCount}). Auth SERP commit skipped.`);
  }

  if (canCommitGuestSerp) {
    txBatch.push((db) => persistGuestSerpAndUnresolvedTx(db, {
      workspaceId: effectiveWorkspaceId, keywordId: kid, resolvedGuestPins: liveResolvedGuestPins, unresolvedGuestPins,
      minRequiredForEviction: effectiveGuestMin, guestIncomplete,
      maxObservedRank: guestMaxObservedRank, cutoffTruncated: guestCutoffTruncated,
      constraintsAlreadyDeferred: true, ksguAlreadyLocked: true, skipTombstoneDisplacement: true
    }));
  }

  // Always displace any tombstoned active/grace Auth/Guest SERP rows immediately into Displaced Vault (`Was #N`) before ksdh/kspp
  if (authPassRan || guestPassRan || deletedPinIds.length > 0) {
    txBatch.push((db) => tombstoneDisplacedPinsTx(db, {
      workspaceId: effectiveWorkspaceId,
      keywordId: kid,
      deletedPinIds
    }));
  }

  const dailyHistoryRows = buildDailyHistoryRows({
    effectiveWorkspaceId, kid, canCommitAuthSerp, canCommitGuestSerp,
    livePreparedPins, dedupAuthPayload, liveResolvedGuestPins, unresolvedGuestPins
  });
  if (dailyHistoryRows.length > 0) {
    txBatch.push((db) => upsertSerpDailyHistoryBatch(db, dailyHistoryRows));
  }

  const mergedSignatureToPinId = buildMergedSignatureToPinId({
    authSignatureDict,
    signatureToPinId,
    pinGroups: [livePreparedPins, liveGuestIngestPins, liveResolvedGuestPins]
  });

  const shouldCapturePromotedAds = capturePromotedAds !== undefined
    ? Boolean(capturePromotedAds)
    : (keywordRow?.capture_promoted_ads != null
      ? Boolean(keywordRow.capture_promoted_ads)
      : (appSettings?.capture_promoted_ads === true));

  const authLegCommitted = Boolean(authPassRan && canCommitAuthSerp);
  const guestLegCommitted = Boolean(guestPassRan && canCommitGuestSerp);

  if (shouldCapturePromotedAds && (authPassRan || guestPassRan)) {
    txBatch.push(async (db, state) => {
      const adRes = await persistSerpPromotedPinsTx(db, {
        workspaceId: effectiveWorkspaceId,
        keywordId: kid,
        authPromoted,
        guestPromoted,
        signatureToPinId: mergedSignatureToPinId,
        authLegCommitted,
        guestLegCommitted,
        deactivateUnseen: Boolean((!authPassRan || canCommitAuthSerp) && (!guestPassRan || canCommitGuestSerp) && (authLegCommitted || guestLegCommitted))
      });
      state.promotedPersistedCount = Number(adRes?.persisted_count || 0);
    });
  }

  const promoPins = buildPromoPinsPayload({
    pinsToIngest,
    livePreparedPins,
    liveGuestIngestPins,
    liveResolvedGuestPins
  });

  if (preparedGuides.length > 0) {
    txBatch.push((db) => persistSearchRankedGuides(db, {
      workspaceId: effectiveWorkspaceId,
      folderId,
      seedKeywordId: kid,
      seedTerm: keywordRow.keyword,
      guides: preparedGuides,
      mode: capsuleMode,
      sourceType: 'serp_capsule',
      hopDepth: 1
    }));
  }

  // Zero-Cost Daily Page-1 Newborn Catch (interactive only; Phase 1A skipTopEnrich defers to Stage 1 consolidate)
  const { newbornCandidatePool, creatorItems } = buildNewbornAndCreatorPayloads({ livePreparedPins, liveGuestIngestPins });
  if (!skipTopEnrich && newbornCaptureEnabled && newbornCandidatePool.length > 0 && (canCommitAuthSerp || canCommitGuestSerp)) {
    txBatch.push(async (db, state) => {
      const res = await stageSerpNewbornDualCapture(db, {
        workspaceId: effectiveWorkspaceId,
        folderId: newbornFolderId ?? folderId,
        keywordId: kid,
        keywordText: keywordRow.keyword,
        pins: newbornCandidatePool,
        appSettings
      });
      state.newbornStagedCount = Number(res?.staged_count || 0);
    });
  }

  if (newbornCandidatePool.length > 0 && (canCommitAuthSerp || canCommitGuestSerp) && creatorItems.length > 0) {
    txBatch.push(async (db, state) => {
      const enrolled = await autoEnrollCreatorTrackedPinsBatch(db, {
        workspaceId: effectiveWorkspaceId,
        items: creatorItems,
        enrollmentSource: 'auto_serp',
        sourceFolderId: folderId
      });
      state.autoEnrolledCreatorPinsCount = Number(enrolled?.enrolled_count || 0);
    });
  }

  const nextTopTitle = effectiveTopPin && (canCommitAuthSerp || canCommitGuestSerp) ? effectiveTopPin.title : (keywordRow.top_pin_title ?? null);
  const nextTopImage = effectiveTopPin && (canCommitAuthSerp || canCommitGuestSerp) ? effectiveTopPin.imageUrl : (keywordRow.top_pin_image ?? null);
  txBatch.push((db) => db`
    UPDATE workspace_keywords SET
      top_pin_id = ${effectiveTopPin && (canCommitAuthSerp || canCommitGuestSerp) ? (clampPgVarchar(effectiveTopPin.pinId, 64, { trim: true }) || null) : (keywordRow.top_pin_id ?? null)},
      top_pin_title = ${nextTopTitle != null ? stripPgNulAndLoneSurrogates(nextTopTitle) : null},
      top_pin_image = ${nextTopImage != null ? stripPgNulAndLoneSurrogates(nextTopImage) : null},
      last_crawled_at = COALESCE(${lastCrawledAtVal}::timestamptz, last_crawled_at),
      last_auth_crawled_at = COALESCE(${lastAuthCrawledAtVal}::timestamptz, last_auth_crawled_at),
      last_guest_crawled_at = COALESCE(${lastGuestCrawledAtVal}::timestamptz, last_guest_crawled_at),
      last_crawl_status = ${crawlStatus},
      crawl_lease_token = CASE WHEN ${skipLeaseRelease} THEN crawl_lease_token ELSE NULL END,
      crawl_lease_until = CASE WHEN ${skipLeaseRelease} THEN crawl_lease_until ELSE NULL END,
      updated_at = NOW(),
      metadata = ${jsonbParam(db, updatedMetadata)}
    WHERE workspace_id = ${effectiveWorkspaceId}
      AND keyword_id = ${kid}
      AND crawl_lease_token = ${effectiveToken}::uuid;
  `);

  const txCounters = (await executeSerpTxBatch(sql, txBatch)) || {};

  // Step C: Decoupled post-commit cross-keyword guest promotion micro-tx (zero hold-and-wait with SERP tx locks).
  if (promoPins.length > 0) {
    try {
      if (isAlreadyInTx) {
        await runInSavepoint(sql, 'serp_guest_promo', (sp) => promoteUnresolvedGuestPinsBatch(sp, promoPins, {
          constraintsAlreadyDeferred: true
        }));
      } else {
        await runInRetryableTx(sql, (tx) => promoteUnresolvedGuestPinsBatch(tx, promoPins, {
          constraintsAlreadyDeferred: false
        }));
      }
    } catch (promoErr) {
      if (isFatalPgSqlError(promoErr)) throw promoErr;
      const errKind = isRetryablePgLockError(promoErr) ? 'lock_conflict' : 'transient';
      console.warn(
        `[SERP Promo] Non-fatal post-commit guest promotion ${errKind} warning for ${redactKeyword(keywordRow?.keyword, { id: kid })} (code=${promoErr?.code || 'N/A'}):`,
        redactSecrets(promoErr?.message || String(promoErr))
      );
    }
  }

  return {
    newbornStagedCount: Number(txCounters.newbornStagedCount || 0),
    autoEnrolledCreatorPinsCount: Number(txCounters.autoEnrolledCreatorPinsCount || 0),
    promotedPersistedCount: Number(txCounters.promotedPersistedCount || 0)
  };
}
