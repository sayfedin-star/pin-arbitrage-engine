/**
 * src/modules/keywords/serp-crawler-post.mjs
 *
 * Atomic Dual-SERP transaction persistence (`universal_master_pins`, `keyword_serp_positions`
 * Auth + Guest + Displaced Vault, `keyword_serp_guest_unresolved`, `keyword_serp_promoted_pins`,
 * `keyword_expansions` `serp_capsule`, Zero-Cost Daily Page-1 Newborn Catch with permanent Dismiss skip,
 * and `auto_serp` Creator Tracked Pins enrollment) (`< 400 LOC`).
 */

import { jsonbParam } from '../../db/client.mjs';
import { extractImageSignature } from '../../domain/normalizers.mjs';
import { redactKeyword } from '../../lib/ci-redaction.mjs';
import {
  isPinTombstoned,
  liveMasterPinPredicateSql
} from '../../lib/live-pin-sql.mjs';
import { ingestPinsBatch } from '../pins/repository.mjs';
import { upsertSerpDailyHistoryBatch } from '../pins/batch-writer-joins.mjs';
import { tombstoneMasterPins } from '../pins/tombstone.mjs';
import { autoEnrollCreatorTrackedPinsBatch } from '../creators/tracked-pins-repo.mjs';
import { persistSearchRankedGuides } from './expansion-engine.mjs';
import { persistGuestSerpAndUnresolvedTx } from './serp-guest-store.mjs';
import { persistSerpPromotedPinsTx } from './serp-promoted-store.mjs';
import { stageSerpNewbornDualCapture } from './serp-newborn-capture.mjs';

export { stageSerpNewbornDualCapture };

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
  kid,
  effectiveWorkspaceId,
  folderId = null,
  keywordRow,
  preparedPins = [],
  droppedOutList = [],
  preparedGuides = [],
  capsuleMode = 'smart_compound',
  hubSerpPayload = [],
  immediateMap = new Map(),
  globalSavesMap = new Map(),
  isSuspectedIncompleteCrawl = false,
  minRequiredForEviction = 5,
  expectedCount = 25,
  priorActiveCount = 0,
  authPassRan = false,
  guestPassRan = false,
  guestIncomplete = false,
  guestMinRequiredForEviction = 5,
  resolvedGuestPins = [],
  unresolvedGuestPins = [],
  guestIngestPins = [],
  authPromoted = [],
  guestPromoted = [],
  signatureToPinId = null,
  newbornCaptureEnabled = true,
  newbornFolderId = null,
  topPin = null,
  lastCrawledAtVal = null,
  lastAuthCrawledAtVal = null,
  lastGuestCrawledAtVal = null,
  crawlStatus = 'ok',
  skipLeaseRelease = false,
  effectiveToken,
  updatedMetadata = {},
  skipTopEnrich = false,
  appSettings = {}
}) {
  const txBatch = [];
  let newbornStagedCount = 0;
  let autoEnrolledCreatorPinsCount = 0;
  let promotedPersistedCount = 0;

  const deletedPinEntryById = new Map();
  const markDeletedPin = (p) => {
    const pid = String(p?.pin_id || '').trim();
    if (!pid || !isPinTombstoned(p)) return false;
    if (!deletedPinEntryById.has(pid)) {
      deletedPinEntryById.set(pid, p);
    }
    return true;
  };
  for (const p of [...(Array.isArray(preparedPins) ? preparedPins : []), ...(Array.isArray(guestIngestPins) ? guestIngestPins : []), ...(Array.isArray(resolvedGuestPins) ? resolvedGuestPins : [])]) {
    markDeletedPin(p);
  }
  const deletedPinIds = Array.from(deletedPinEntryById.keys()).sort((a, b) => a.localeCompare(b));
  const livePreparedPins = (Array.isArray(preparedPins) ? preparedPins : []).filter((p) => !deletedPinEntryById.has(String(p?.pin_id || '').trim()));
  const liveGuestIngestPins = (Array.isArray(guestIngestPins) ? guestIngestPins : []).filter((p) => !deletedPinEntryById.has(String(p?.pin_id || '').trim()));
  const liveResolvedGuestPins = (Array.isArray(resolvedGuestPins) ? resolvedGuestPins : []).filter((p) => !deletedPinEntryById.has(String(p?.pin_id || '').trim()));
  const liveHubSerpPayload = (Array.isArray(hubSerpPayload) ? hubSerpPayload : []).filter((r) => !deletedPinEntryById.has(String(r?.pin_id || '').trim()));
  const effectiveTopPin = (topPin && deletedPinEntryById.has(String(topPin.pinId || '')))
    ? (livePreparedPins.find((p) => p?.image_url)
      ? (() => { const fp = livePreparedPins.find((p) => p?.image_url); return { pinId: fp.pin_id, title: fp.title || '', imageUrl: fp.image_url }; })()
      : null)
    : topPin;

  const resolvedGuestIdSet = new Set(
    liveResolvedGuestPins
      .map((gp) => String(gp?.pin_id || '').trim())
      .filter(Boolean)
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

  const pinsToIngest = Array.from(pinsToIngestById.values()).sort((a, b) => a.pin_id.localeCompare(b.pin_id));
  if (pinsToIngest.length > 0) {
    txBatch.push((db) => ingestPinsBatch(db, pinsToIngest, { pillar: 'keyword', inTransaction: true, skipSerpUpsert: true }));
  }

  // Rule A/B: Stamp canonical tombstone + clear all 8 live velocities ONLY on already-cataloged UMP rows
  // (never mint ghost 0-save UMP rows for uncataloged 404 pins) and displace active SERP rows into Vault.
  if (deletedPinIds.length > 0) {
    const tombstoneEntries = deletedPinIds.map((pid) => deletedPinEntryById.get(pid));
    txBatch.push((db) => tombstoneMasterPins(db, tombstoneEntries, {
      inTransaction: true,
      displaceSerp: true
    }));
  }

  if (authPassRan && liveHubSerpPayload.length > 0 && !isSuspectedIncompleteCrawl) {
    txBatch.push((db) => db`
      INSERT INTO keyword_serp_positions (
        workspace_id, keyword_id, pin_id, rank_position, prev_rank_position,
        best_auth_rank, best_auth_rank_at,
        is_displaced, last_known_rank, auth_last_seen_at, crawled_at, updated_at
      )
      SELECT
        ${effectiveWorkspaceId}, ${kid}, u.pin_id, u.rank_position, u.prev_rank_position,
        u.rank_position, COALESCE(u.crawled_at::timestamptz, NOW()),
        FALSE, u.rank_position, COALESCE(u.crawled_at::timestamptz, NOW()), u.crawled_at::timestamptz, NOW()
      FROM jsonb_to_recordset(${jsonbParam(db, liveHubSerpPayload)}) AS u(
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

    const pinIds = livePreparedPins.map((p) => p.pin_id);
    if (pinIds.length >= minRequiredForEviction) {
      txBatch.push((db) => db`
        WITH active_top10_stats AS (
          SELECT
            COALESCE(PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY ump.save_count), 500)::numeric AS median_saves,
            COUNT(*) FILTER (WHERE ump.is_linkless = TRUE OR ump.clean_domain IS NULL)::int AS domainless_top10
          FROM keyword_serp_positions ksp
          JOIN universal_master_pins ump ON ump.pin_id = ksp.pin_id
          WHERE ksp.workspace_id = ${effectiveWorkspaceId}
            AND ksp.keyword_id = ${kid}
            AND ksp.is_displaced = FALSE
            AND (ksp.rank_position <= 10 OR ksp.guest_rank_position <= 10)
        )
        UPDATE keyword_serp_positions SET
          is_displaced = (keyword_serp_positions.guest_rank_position IS NULL),
          last_known_rank = COALESCE(keyword_serp_positions.rank_position, keyword_serp_positions.last_known_rank),
          rank_position = NULL,
          displaced_date = CASE
            WHEN keyword_serp_positions.guest_rank_position IS NULL
            THEN COALESCE(keyword_serp_positions.displaced_date, NOW())
            ELSE NULL
          END,
          vacuum_opportunity_score = CASE
            WHEN keyword_serp_positions.guest_rank_position IS NULL THEN (
              SELECT
                LEAST(100, GREATEST(10, ROUND(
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
        WHERE workspace_id = ${effectiveWorkspaceId}
          AND keyword_id = ${kid}
          AND rank_position IS NOT NULL
          AND NOT (pin_id = ANY(${pinIds}))
          AND NOT EXISTS (
            SELECT 1 FROM keyword_ignored_pins kip
            WHERE kip.workspace_id = ${effectiveWorkspaceId}
              AND kip.keyword_id = ${kid}
              AND kip.pin_id = keyword_serp_positions.pin_id
          );
      `);
    } else if (pinIds.length > 0) {
      console.warn(`[SERP Guard] Auth crawl returned only ${pinIds.length} pins for ${redactKeyword(keywordRow.keyword, { id: kid })} (Dynamic Threshold: ${minRequiredForEviction}, Expected: ${expectedCount}, Prior Active: ${priorActiveCount}). Auth displacement skipped.`);
    }
  }

  if (guestPassRan) {
    txBatch.push((db) => persistGuestSerpAndUnresolvedTx(db, {
      workspaceId: effectiveWorkspaceId,
      keywordId: kid,
      resolvedGuestPins: liveResolvedGuestPins,
      unresolvedGuestPins,
      minRequiredForEviction: guestMinRequiredForEviction,
      guestIncomplete
    }));
  }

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
  const dailyHistoryRows = Array.from(dailyHistoryByKey.values());
  if (dailyHistoryRows.length > 0) {
    txBatch.push((db) => upsertSerpDailyHistoryBatch(db, dailyHistoryRows));
  }

  // Always displace any tombstoned active Auth/Guest SERP rows cleanly into Displaced Vault (`Was #N`)
  if (authPassRan || guestPassRan || deletedPinIds.length > 0) {
    txBatch.push((db) => db`
      UPDATE keyword_serp_positions ksp
      SET
        is_displaced = TRUE,
        last_known_rank = COALESCE(ksp.rank_position, ksp.last_known_rank),
        last_known_guest_rank = COALESCE(ksp.guest_rank_position, ksp.last_known_guest_rank),
        rank_position = NULL,
        guest_rank_position = NULL,
        displaced_date = COALESCE(ksp.displaced_date, NOW()),
        updated_at = NOW()
      WHERE ksp.workspace_id = ${effectiveWorkspaceId}
        AND ksp.keyword_id = ${kid}
        AND (ksp.is_displaced = FALSE OR ksp.rank_position IS NOT NULL OR ksp.guest_rank_position IS NOT NULL)
        AND (
          ksp.pin_id = ANY(${deletedPinIds}::text[])
          OR EXISTS (
            SELECT 1 FROM universal_master_pins ump_d
            WHERE ump_d.pin_id = ksp.pin_id
              AND NOT ${liveMasterPinPredicateSql(db, 'ump_d')}
          )
        );
    `);
  }

  if (authPassRan || guestPassRan) {
    txBatch.push(async (db) => {
      const adRes = await persistSerpPromotedPinsTx(db, {
        workspaceId: effectiveWorkspaceId,
        keywordId: kid,
        authPromoted,
        guestPromoted,
        signatureToPinId,
        deactivateUnseen: (!isSuspectedIncompleteCrawl || !authPassRan) && (!guestIncomplete || !guestPassRan)
      });
      promotedPersistedCount = Number(adRes?.persisted_count || 0);
    });
  }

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

  // Zero-Cost Daily Page-1 Newborn Catch (Auth + Resolved Guest Page-1 live entrants; never tombstoned pins)
  const newbornCandidatePool = [];
  const seenNewbornPids = new Set();
  for (const p of [...livePreparedPins, ...liveGuestIngestPins]) {
    const pid = String(p?.pin_id || '').trim();
    if (!pid || seenNewbornPids.has(pid) || isPinTombstoned(p)) continue;
    seenNewbornPids.add(pid);
    newbornCandidatePool.push(p);
  }
  if (newbornCaptureEnabled && newbornCandidatePool.length > 0 && (!isSuspectedIncompleteCrawl || guestPassRan)) {
    txBatch.push(async (db) => {
      const res = await stageSerpNewbornDualCapture(db, {
        workspaceId: effectiveWorkspaceId,
        folderId: newbornFolderId ?? folderId,
        keywordId: kid,
        keywordText: keywordRow.keyword,
        pins: newbornCandidatePool,
        appSettings
      });
      newbornStagedCount = Number(res?.staged_count || 0);
    });
  }

  if (newbornCandidatePool.length > 0 && (!isSuspectedIncompleteCrawl || guestPassRan)) {
    const creatorItems = newbornCandidatePool
      .map((p) => ({
        pin_id: p.pin_id,
        creator_username: p.creator_username || p.metadata?.pinner?.username || '',
        origin_creator_username: p.origin_creator_username || '',
        pinner_username: p.pinner_username || p.metadata?.pinner?.username || ''
      }))
      .filter((it) => it.creator_username || it.origin_creator_username || it.pinner_username);

    if (creatorItems.length > 0) {
      txBatch.push(async (db) => {
        const enrolled = await autoEnrollCreatorTrackedPinsBatch(db, {
          workspaceId: effectiveWorkspaceId,
          items: creatorItems,
          enrollmentSource: 'auto_serp',
          sourceFolderId: folderId
        });
        autoEnrolledCreatorPinsCount = Number(enrolled?.enrolled_count || 0);
      });
    }
  }

  txBatch.push((db) => db`
    UPDATE workspace_keywords SET
      top_pin_id = ${effectiveTopPin && !isSuspectedIncompleteCrawl ? effectiveTopPin.pinId : (keywordRow.top_pin_id ?? null)},
      top_pin_title = ${effectiveTopPin && !isSuspectedIncompleteCrawl ? effectiveTopPin.title : (keywordRow.top_pin_title ?? null)},
      top_pin_image = ${effectiveTopPin && !isSuspectedIncompleteCrawl ? effectiveTopPin.imageUrl : (keywordRow.top_pin_image ?? null)},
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

  return { newbornStagedCount, autoEnrolledCreatorPinsCount, promotedPersistedCount };
}
