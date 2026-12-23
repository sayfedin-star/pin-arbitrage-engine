/**
 * src/modules/keywords/serp-crawler-post.mjs
 *
 * Atomic Dual-SERP transaction persistence (`universal_master_pins`, `keyword_serp_positions`
 * Auth + Guest + Displaced Vault, `keyword_serp_guest_unresolved`, `keyword_serp_promoted_pins`,
 * `keyword_expansions` `serp_capsule`, Zero-Cost Daily Page-1 Newborn Catch with permanent Dismiss skip,
 * and `auto_serp` Creator Tracked Pins enrollment) (`< 400 LOC`).
 */

import { jsonbParam, runInRetryableTx, runInSavepoint, isRetryablePgLockError } from '../../db/client.mjs';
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
  const canCommitAuthSerp = Boolean(authPassRan && !isSuspectedIncompleteCrawl && dedupAuthPayload.length >= minRequiredForEviction);
  const canCommitGuestSerp = Boolean(guestPassRan && !guestIncomplete && totalLiveGuestObserved >= guestMinRequiredForEviction);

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
          ELSE COALESCE(keyword_serp_positions.prev_rank_position, EXCLUDED.prev_rank_position)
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
        is_displaced = FALSE,
        displaced_date = NULL,
        last_known_rank = EXCLUDED.rank_position,
        auth_last_seen_at = COALESCE(EXCLUDED.crawled_at, NOW()),
        crawled_at = COALESCE(EXCLUDED.crawled_at, keyword_serp_positions.crawled_at),
        updated_at = NOW();
    `);

    txBatch.push((db) => db`
      WITH active_top10_stats AS (
        SELECT
          COALESCE(PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY ump.save_count), 500)::numeric AS median_saves,
          COUNT(*) FILTER (WHERE ump.is_linkless = TRUE OR ump.clean_domain IS NULL)::int AS domainless_top10
        FROM keyword_serp_positions ksp
        JOIN universal_master_pins ump ON ump.pin_id = ksp.pin_id
        WHERE ksp.workspace_id = ${effectiveWorkspaceId} AND ksp.keyword_id = ${kid}
          AND ksp.is_displaced = FALSE AND (ksp.rank_position <= 10 OR ksp.guest_rank_position <= 10)
      )
      UPDATE keyword_serp_positions SET
        is_displaced = (keyword_serp_positions.guest_rank_position IS NULL),
        last_known_rank = COALESCE(keyword_serp_positions.rank_position, keyword_serp_positions.last_known_rank),
        rank_position = NULL,
        displaced_date = CASE WHEN keyword_serp_positions.guest_rank_position IS NULL THEN COALESCE(keyword_serp_positions.displaced_date, NOW()) ELSE NULL END,
        vacuum_opportunity_score = CASE
          WHEN keyword_serp_positions.guest_rank_position IS NULL THEN (
            SELECT LEAST(100, GREATEST(10, ROUND(
              (55.0 * EXP(-0.045 * GREATEST(0, COALESCE(keyword_serp_positions.rank_position, keyword_serp_positions.last_known_rank, keyword_serp_positions.last_known_guest_rank, 30) - 1)))
              + LEAST(25, ast.domainless_top10 * 8)
              + LEAST(20, ROUND(15.0 * (COALESCE(ump.save_count, 0)::numeric / GREATEST(100, ast.median_saves))))
            )))::double precision
            FROM active_top10_stats ast
            LEFT JOIN universal_master_pins ump ON ump.pin_id = keyword_serp_positions.pin_id
          )
          ELSE keyword_serp_positions.vacuum_opportunity_score
        END,
        updated_at = NOW()
      FROM (
        SELECT ksp_ev.workspace_id, ksp_ev.keyword_id, ksp_ev.pin_id
        FROM keyword_serp_positions ksp_ev
        WHERE ksp_ev.workspace_id = ${effectiveWorkspaceId} AND ksp_ev.keyword_id = ${kid} AND ksp_ev.rank_position IS NOT NULL
          AND (
            NOT (ksp_ev.pin_id = ANY(${activeAuthPinIds}::text[]))
            OR EXISTS (
              SELECT 1 FROM keyword_ignored_pins kip
              WHERE kip.workspace_id = ${effectiveWorkspaceId} AND kip.keyword_id = ${kid} AND kip.pin_id = ksp_ev.pin_id
            )
          )
        ORDER BY ksp_ev.workspace_id ASC, ksp_ev.keyword_id ASC, ksp_ev.pin_id ASC
        FOR UPDATE OF ksp_ev
      ) locked_ksp
      WHERE keyword_serp_positions.workspace_id = locked_ksp.workspace_id
        AND keyword_serp_positions.keyword_id = locked_ksp.keyword_id
        AND keyword_serp_positions.pin_id = locked_ksp.pin_id;
    `);
  } else if (authPassRan && dedupAuthPayload.length > 0) {
    console.warn(`[SERP Guard] Auth crawl returned only ${dedupAuthPayload.length} pins for ${redactKeyword(keywordRow.keyword, { id: kid })} (Dynamic Threshold: ${minRequiredForEviction}, Expected: ${expectedCount}, Prior Active: ${priorActiveCount}). Auth SERP commit skipped.`);
  }

  if (canCommitGuestSerp) {
    txBatch.push((db) => persistGuestSerpAndUnresolvedTx(db, {
      workspaceId: effectiveWorkspaceId, keywordId: kid, resolvedGuestPins: liveResolvedGuestPins, unresolvedGuestPins,
      minRequiredForEviction: guestMinRequiredForEviction, guestIncomplete,
      constraintsAlreadyDeferred: true, ksguAlreadyLocked: true, skipTombstoneDisplacement: true
    }));
  }

  // Always displace any tombstoned active Auth/Guest SERP rows cleanly into Displaced Vault (`Was #N`) before ksdh/kspp
  if (authPassRan || guestPassRan || deletedPinIds.length > 0) {
    txBatch.push((db) => db`
      UPDATE keyword_serp_positions ksp
      SET is_displaced = TRUE,
        last_known_rank = COALESCE(ksp.rank_position, ksp.last_known_rank),
        last_known_guest_rank = COALESCE(ksp.guest_rank_position, ksp.last_known_guest_rank),
        rank_position = NULL, guest_rank_position = NULL,
        displaced_date = COALESCE(ksp.displaced_date, NOW()), updated_at = NOW()
      FROM (
        SELECT ksp_t.workspace_id, ksp_t.keyword_id, ksp_t.pin_id
        FROM keyword_serp_positions ksp_t
        WHERE ksp_t.workspace_id = ${effectiveWorkspaceId} AND ksp_t.keyword_id = ${kid}
          AND (ksp_t.is_displaced = FALSE OR ksp_t.rank_position IS NOT NULL OR ksp_t.guest_rank_position IS NOT NULL)
          AND (
            ksp_t.pin_id = ANY(${deletedPinIds}::text[])
            OR EXISTS (SELECT 1 FROM universal_master_pins ump_d WHERE ump_d.pin_id = ksp_t.pin_id AND NOT ${liveMasterPinPredicateSql(db, 'ump_d')})
          )
        ORDER BY ksp_t.workspace_id ASC, ksp_t.keyword_id ASC, ksp_t.pin_id ASC
        FOR UPDATE OF ksp_t
      ) locked_t
      WHERE ksp.workspace_id = locked_t.workspace_id AND ksp.keyword_id = locked_t.keyword_id AND ksp.pin_id = locked_t.pin_id;
    `);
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

  if (authPassRan || guestPassRan) {
    txBatch.push(async (db, state) => {
      const adRes = await persistSerpPromotedPinsTx(db, {
        workspaceId: effectiveWorkspaceId,
        keywordId: kid,
        authPromoted,
        guestPromoted,
        signatureToPinId: mergedSignatureToPinId,
        deactivateUnseen: (!authPassRan || canCommitAuthSerp) && (!guestPassRan || canCommitGuestSerp)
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
