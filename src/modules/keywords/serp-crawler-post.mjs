/**
 * src/modules/keywords/serp-crawler-post.mjs
 *
 * Atomic Dual-SERP transaction persistence (`universal_master_pins`, `keyword_serp_positions`
 * Auth + Guest + Displaced Vault, `keyword_serp_guest_unresolved`, `keyword_serp_promoted_pins`,
 * `keyword_expansions` `serp_capsule`, Zero-Cost Daily Page-1 Newborn Catch with permanent Dismiss skip,
 * and `auto_serp` Creator Tracked Pins enrollment) (`< 400 LOC`).
 */

import { jsonbParam } from '../../db/client.mjs';
import { redactKeyword } from '../../lib/ci-redaction.mjs';
import { ingestPinsBatch } from '../pins/repository.mjs';
import { autoEnrollCreatorTrackedPinsBatch } from '../creators/tracked-pins-repo.mjs';
import { resolvePinVerifiedAgeDays } from '../related-pins/rule-evaluator.mjs';
import { persistSearchRankedGuides } from './expansion-engine.mjs';
import { persistGuestSerpAndUnresolvedTx } from './serp-guest-store.mjs';
import { persistSerpPromotedPinsTx } from './serp-promoted-store.mjs';

/**
 * Post-SERP Zero-Cost Daily Page-1 Newborn Catch:
 * Stages qualifying fresh Page-1 SERP pins into `workspace_newborn_pins` (after `ingestPinsBatch`),
 * permanently skipping any pin previously marked `stage = 'discarded'` in this workspace.
 */
export async function stageSerpNewbornDualCapture(db, {
  workspaceId = 1,
  folderId = null,
  keywordId = null,
  keywordText = '',
  pins = [],
  appSettings = {}
} = {}) {
  if (typeof db !== 'function' || !Array.isArray(pins) || pins.length === 0) {
    return { staged_count: 0 };
  }

  const maxAgeDays = Math.max(1, Math.min(365, Number(appSettings?.max_pin_age_days ?? 30) || 30));
  const minRepins = Math.max(0, Number(appSettings?.min_repin_count ?? 1500) || 0);
  const minSaves = Math.max(0, Number(appSettings?.min_save_count ?? 0) || 0);
  const nowMs = Date.now();

  const stagedById = new Map();
  for (const p of pins) {
    const pid = String(p?.pin_id || '').trim();
    if (!pid || stagedById.has(pid)) continue;
    const ageDays = resolvePinVerifiedAgeDays(p, nowMs);
    if (ageDays === null || ageDays > maxAgeDays) continue;

    const saves = Number(p.save_count ?? 0) || 0;
    const repins = Number(p.repin_count ?? 0) || 0;
    const meetsRepins = minRepins <= 0 || repins >= minRepins;
    const meetsSaves = minSaves <= 0 || saves >= minSaves;
    if (!meetsRepins || !meetsSaves) continue;

    const rawFollowerCount = p.metadata?.pinner?.follower_count;
    const followerCount = (
      rawFollowerCount !== null &&
      rawFollowerCount !== undefined &&
      rawFollowerCount !== '' &&
      Number.isFinite(Number(rawFollowerCount))
    ) ? Math.max(0, Number(rawFollowerCount)) : null;
    const outlierRatio = (followerCount !== null && saves > 0)
      ? Number((saves / Math.max(followerCount, 50)).toFixed(4))
      : null;
    const rawGolden = (saves + repins * 1.5) / Math.max(1, ageDays);
    const goldenScore = Math.min(100, Math.max(0, Number(rawGolden.toFixed(2))));

    stagedById.set(pid, {
      workspace_id: workspaceId,
      pin_id: pid,
      folder_id: folderId,
      source_keyword_id: keywordId,
      seed_query: String(keywordText || '').slice(0, 240),
      golden_score: goldenScore,
      is_golden_pin: goldenScore >= 10 || repins >= Math.max(20, minRepins),
      outlier_ratio: outlierRatio,
      discovery_board_name: p.board_name || p.metadata?.board_name || null,
      discovery_board_url: p.metadata?.board_url || null,
      metadata: {
        captured_from: 'serp_dual_capture',
        rank_position: p.rank_position ?? null,
        guest_rank_position: p.guest_rank_position ?? null,
        pinner_follower_count: followerCount,
        pinner_pin_count: p.metadata?.pinner?.pin_count ?? null
      }
    });
  }

  const rows = Array.from(stagedById.values()).sort((a, b) => a.pin_id.localeCompare(b.pin_id));
  if (rows.length === 0) return { staged_count: 0 };

  const inserted = await db`
    INSERT INTO workspace_newborn_pins (
      workspace_id, pin_id, stage, qualified, folder_id, source_keyword_id,
      first_surface, discovered_surfaces, seed_query,
      discovery_board_name, discovery_board_url,
      golden_score, is_golden_pin, outlier_ratio,
      first_seen_at, last_seen_at, updated_at, metadata
    )
    SELECT
      r.workspace_id,
      r.pin_id,
      'discovered',
      TRUE,
      r.folder_id,
      r.source_keyword_id,
      'serp_dual_capture',
      '["serp_dual_capture"]'::jsonb,
      r.seed_query,
      r.discovery_board_name,
      r.discovery_board_url,
      r.golden_score,
      r.is_golden_pin,
      r.outlier_ratio,
      NOW(),
      NOW(),
      NOW(),
      COALESCE(r.metadata, '{}'::jsonb)
    FROM jsonb_to_recordset(${jsonbParam(db, rows)}) AS r(
      workspace_id int,
      pin_id varchar,
      folder_id int,
      source_keyword_id int,
      seed_query text,
      golden_score double precision,
      is_golden_pin boolean,
      outlier_ratio double precision,
      discovery_board_name text,
      discovery_board_url text,
      metadata jsonb
    )
    WHERE EXISTS (
      SELECT 1 FROM universal_master_pins ump WHERE ump.pin_id = r.pin_id
    )
    AND NOT EXISTS (
      SELECT 1 FROM workspace_newborn_pins d
      WHERE d.workspace_id = r.workspace_id
        AND d.pin_id = r.pin_id
        AND d.stage = 'discarded'
    )
    ORDER BY r.pin_id ASC
    ON CONFLICT (workspace_id, pin_id) DO UPDATE SET
      qualified = TRUE,
      folder_id = COALESCE(workspace_newborn_pins.folder_id, EXCLUDED.folder_id),
      source_keyword_id = COALESCE(workspace_newborn_pins.source_keyword_id, EXCLUDED.source_keyword_id),
      seed_query = COALESCE(NULLIF(workspace_newborn_pins.seed_query, ''), EXCLUDED.seed_query),
      golden_score = GREATEST(workspace_newborn_pins.golden_score, EXCLUDED.golden_score),
      is_golden_pin = workspace_newborn_pins.is_golden_pin OR EXCLUDED.is_golden_pin,
      outlier_ratio = COALESCE(EXCLUDED.outlier_ratio, workspace_newborn_pins.outlier_ratio),
      discovered_surfaces = CASE
        WHEN workspace_newborn_pins.discovered_surfaces ? 'serp_dual_capture' THEN workspace_newborn_pins.discovered_surfaces
        ELSE workspace_newborn_pins.discovered_surfaces || '["serp_dual_capture"]'::jsonb
      END,
      last_seen_at = NOW(),
      updated_at = NOW()
    WHERE workspace_newborn_pins.stage <> 'discarded'
    RETURNING pin_id;
  `;

  return { staged_count: Array.isArray(inserted) ? inserted.length : 0 };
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

  const resolvedGuestIdSet = new Set(
    (Array.isArray(resolvedGuestPins) ? resolvedGuestPins : [])
      .map((gp) => String(gp?.pin_id || '').trim())
      .filter(Boolean)
  );
  const pinsToIngestById = new Map();
  if (authPassRan && !isSuspectedIncompleteCrawl && (preparedPins.length > 0 || droppedOutList.length > 0)) {
    for (const p of preparedPins) {
      const pid = String(p.pin_id || '');
      if (!pid) continue;
      const isExistingPin = immediateMap.has(pid) || globalSavesMap.has(pid);
      if (skipTopEnrich && isExistingPin) continue;
      pinsToIngestById.set(pid, { ...p, keyword_id: kid, is_displaced: false });
    }
  } else if (guestPassRan && resolvedGuestIdSet.size > 0 && preparedPins.length > 0) {
    // Incomplete/skipped Auth write safety: still guarantee UMP existence for Tier-1 resolved Guest pins
    for (const p of preparedPins) {
      const pid = String(p.pin_id || '');
      if (!pid || !resolvedGuestIdSet.has(pid)) continue;
      pinsToIngestById.set(pid, { ...p, keyword_id: kid, is_displaced: false });
    }
  }
  if (guestPassRan && Array.isArray(guestIngestPins) && guestIngestPins.length > 0) {
    for (const gp of guestIngestPins) {
      const pid = String(gp?.pin_id || '');
      if (!pid || pinsToIngestById.has(pid)) continue;
      pinsToIngestById.set(pid, { ...gp, keyword_id: kid, is_displaced: false });
    }
  }

  const pinsToIngest = Array.from(pinsToIngestById.values()).sort((a, b) => a.pin_id.localeCompare(b.pin_id));
  if (pinsToIngest.length > 0) {
    txBatch.push((db) => ingestPinsBatch(db, pinsToIngest, { pillar: 'keyword', inTransaction: true, skipSerpUpsert: true }));
  }

  if (authPassRan && hubSerpPayload.length > 0 && !isSuspectedIncompleteCrawl) {
    txBatch.push((db) => db`
      INSERT INTO keyword_serp_positions (
        workspace_id, keyword_id, pin_id, rank_position, prev_rank_position,
        is_displaced, last_known_rank, crawled_at, updated_at
      )
      SELECT
        ${effectiveWorkspaceId}, ${kid}, u.pin_id, u.rank_position, u.prev_rank_position,
        FALSE, u.rank_position, u.crawled_at::timestamptz, NOW()
      FROM jsonb_to_recordset(${jsonbParam(db, hubSerpPayload)}) AS u(
        pin_id text, rank_position int, prev_rank_position int, crawled_at text
      )
      WHERE EXISTS (SELECT 1 FROM universal_master_pins ump WHERE ump.pin_id = u.pin_id)
      AND NOT EXISTS (
        SELECT 1 FROM keyword_ignored_pins kip
        WHERE kip.workspace_id = ${effectiveWorkspaceId}
          AND kip.keyword_id = ${kid}
          AND kip.pin_id = u.pin_id
      )
      ORDER BY u.pin_id ASC
      ON CONFLICT (workspace_id, keyword_id, pin_id) DO UPDATE SET
        prev_rank_position = COALESCE(keyword_serp_positions.rank_position, EXCLUDED.prev_rank_position),
        rank_position = EXCLUDED.rank_position,
        is_displaced = FALSE,
        displaced_date = NULL,
        last_known_rank = EXCLUDED.rank_position,
        crawled_at = COALESCE(EXCLUDED.crawled_at, keyword_serp_positions.crawled_at),
        updated_at = NOW();
    `);

    const pinIds = preparedPins.map((p) => p.pin_id);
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
      resolvedGuestPins,
      unresolvedGuestPins,
      minRequiredForEviction: guestMinRequiredForEviction,
      guestIncomplete
    }));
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

  // Zero-Cost Daily Page-1 Newborn Catch (Auth + Resolved Guest Page-1 entrants)
  const newbornCandidatePool = [];
  const seenNewbornPids = new Set();
  for (const p of [...preparedPins, ...guestIngestPins]) {
    const pid = String(p?.pin_id || '').trim();
    if (!pid || seenNewbornPids.has(pid)) continue;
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
      top_pin_id = ${topPin && !isSuspectedIncompleteCrawl ? topPin.pinId : (keywordRow.top_pin_id ?? null)},
      top_pin_title = ${topPin && !isSuspectedIncompleteCrawl ? topPin.title : (keywordRow.top_pin_title ?? null)},
      top_pin_image = ${topPin && !isSuspectedIncompleteCrawl ? topPin.imageUrl : (keywordRow.top_pin_image ?? null)},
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
