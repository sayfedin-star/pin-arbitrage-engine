/**
 * src/modules/keywords/serp-crawler-post.mjs
 *
 * Extracted SERP transaction persistence, post-SERP Newborn Dual Capture (`workspace_newborn_pins`),
 * `keyword_expansions` (`serp_capsule`) writer, Creator Tracked Pins auto-enrollment (`auto_serp`),
 * and Smart Related Pins auto-trigger (`< 500 LOC`).
 */

import { jsonbParam } from '../../db/client.mjs';
import { redactKeyword } from '../../lib/ci-redaction.mjs';
import { ingestPinsBatch } from '../pins/repository.mjs';
import { autoEnrollCreatorTrackedPinsBatch } from '../creators/tracked-pins-repo.mjs';
import { autoSeedQualifyingPinsForGraph, resolvePinVerifiedAgeDays } from '../related-pins/rule-evaluator.mjs';
import { persistSearchRankedGuides } from './expansion-engine.mjs';

/**
 * Post-SERP Newborn Dual Capture at ZERO extra requests:
 * Stages qualifying fresh Top-N SERP pins into `workspace_newborn_pins` (after `ingestPinsBatch`).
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
  const minRepins = Math.max(0, Number(appSettings?.min_repin_count ?? 20) || 0);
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
    RETURNING pin_id;
  `;

  return { staged_count: Array.isArray(inserted) && inserted.length > 0 ? inserted.length : rows.length };
}

/**
 * Executes the atomic SERP persistence bundle:
 * 1. `ingestPinsBatch` (`universal_master_pins` + `pins_daily_metrics`)
 * 2. `keyword_serp_positions` upsert + e1 purge + dynamic displacement (`vacuum_opportunity_score`)
 * 3. `keyword_expansions` (`persistSearchRankedGuides`, `source_type = 'serp_capsule'`)
 * 4. Post-SERP Newborn Dual Capture (`workspace_newborn_pins`)
 * 5. `autoEnrollCreatorTrackedPinsBatch` (`enrollmentSource = 'auto_serp'`)
 * 6. `tracked_keywords` metadata & lease update
 */
export async function persistSerpTransaction(sql, {
  kid,
  effectiveWorkspaceId,
  folderId = null,
  keywordRow,
  preparedPins,
  droppedOutList,
  preparedGuides,
  capsuleMode = 'smart_compound',
  hubSerpPayload,
  immediateMap,
  globalSavesMap,
  isSuspectedIncompleteCrawl,
  minRequiredForEviction,
  expectedCount,
  priorActiveCount,
  topPin,
  finalVelocity,
  lastCrawledAtVal,
  skipLeaseRelease,
  effectiveToken,
  updatedMetadata,
  skipTopEnrich = false,
  appSettings = {}
}) {
  const txBatch = [];
  let newbornStagedCount = 0;
  let autoEnrolledCreatorPinsCount = 0;

  if (!isSuspectedIncompleteCrawl && (preparedPins.length > 0 || droppedOutList.length > 0)) {
    const pinsToIngest = [];
    for (const p of preparedPins) {
      const pid = String(p.pin_id || '');
      if (!pid) continue;
      const isExistingPin = immediateMap.has(pid) || globalSavesMap.has(pid);
      if (skipTopEnrich && isExistingPin) continue;
      pinsToIngest.push({ ...p, keyword_id: kid, is_displaced: false });
    }
    if (pinsToIngest.length > 0) {
      txBatch.push((db) => ingestPinsBatch(db, pinsToIngest, { pillar: 'keyword', inTransaction: true, skipSerpUpsert: true }));
    }
  }

  if (hubSerpPayload.length > 0 && !isSuspectedIncompleteCrawl) {
    txBatch.push((db) => db`
      INSERT INTO keyword_serp_positions (
        keyword_id, pin_id, rank_position, prev_rank_position,
        is_displaced, last_known_rank, crawled_at, updated_at
      )
      SELECT
        ${kid}, u.pin_id, u.rank_position, u.prev_rank_position,
        FALSE, u.rank_position, u.crawled_at::timestamptz, NOW()
      FROM jsonb_to_recordset(${jsonbParam(db, hubSerpPayload)}) AS u(
        pin_id text, rank_position int, prev_rank_position int, crawled_at text
      )
      WHERE EXISTS (SELECT 1 FROM universal_master_pins ump WHERE ump.pin_id = u.pin_id)
      AND NOT (
        EXISTS (
          SELECT 1 FROM keyword_ignored_pins kip
          WHERE kip.keyword_id = ${kid}
            AND kip.pin_id = u.pin_id
            AND (
              kip.workspace_id = ${effectiveWorkspaceId}
              OR EXISTS (SELECT 1 FROM keyword_folder_items kfi_any WHERE kfi_any.keyword_id = ${kid})
            )
        )
        AND NOT EXISTS (
          SELECT 1
          FROM keyword_folder_items kfi_a
          JOIN keyword_folders kf_a ON kf_a.id = kfi_a.folder_id
          WHERE kfi_a.keyword_id = ${kid}
            AND NOT EXISTS (
              SELECT 1 FROM keyword_ignored_pins kip_a
              WHERE kip_a.workspace_id = kf_a.workspace_id
                AND kip_a.keyword_id = ${kid}
                AND kip_a.pin_id = u.pin_id
            )
        )
      )
      ORDER BY u.pin_id ASC
      ON CONFLICT (keyword_id, pin_id) DO UPDATE SET
        prev_rank_position = COALESCE(keyword_serp_positions.rank_position, EXCLUDED.prev_rank_position),
        rank_position = EXCLUDED.rank_position,
        is_displaced = FALSE,
        displaced_date = NULL,
        last_known_rank = EXCLUDED.rank_position,
        crawled_at = COALESCE(EXCLUDED.crawled_at, keyword_serp_positions.crawled_at),
        updated_at = NOW();
    `);

    const pinIds = preparedPins.map((p) => p.pin_id);
    if (pinIds.some((id) => /^\d+$/.test(String(id)))) {
      txBatch.push((db) => db`DELETE FROM keyword_serp_positions WHERE keyword_id = ${kid} AND pin_id LIKE 'e1_%';`);
    }

    if (pinIds.length >= minRequiredForEviction) {
      txBatch.push((db) => db`
        WITH active_top10_stats AS (
          SELECT
            COALESCE(PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY ump.save_count), 500)::numeric AS median_saves,
            COUNT(*) FILTER (WHERE LOWER(BTRIM(COALESCE(ump.clean_domain, ''))) IN ('', 'uploaded by user', 'uploaded-by-user', 'organic'))::int AS domainless_top10
          FROM keyword_serp_positions ksp
          JOIN universal_master_pins ump ON ump.pin_id = ksp.pin_id
          WHERE ksp.keyword_id = ${kid} AND ksp.is_displaced = FALSE AND ksp.rank_position <= 10
        )
        UPDATE keyword_serp_positions SET
          is_displaced = TRUE,
          last_known_rank = COALESCE(keyword_serp_positions.rank_position, keyword_serp_positions.last_known_rank),
          rank_position = NULL,
          displaced_date = COALESCE(keyword_serp_positions.displaced_date, NOW()),
          vacuum_opportunity_score = (
            SELECT
              LEAST(100, GREATEST(10, ROUND(
                (55.0 * EXP(-0.045 * GREATEST(0, COALESCE(keyword_serp_positions.rank_position, keyword_serp_positions.last_known_rank, 30) - 1)))
                + LEAST(25, ast.domainless_top10 * 8)
                + LEAST(20, ROUND(15.0 * (COALESCE(ump.save_count, 0)::numeric / GREATEST(100, ast.median_saves))))
              )))::double precision
            FROM active_top10_stats ast
            LEFT JOIN universal_master_pins ump ON ump.pin_id = keyword_serp_positions.pin_id
          ),
          updated_at = NOW()
        WHERE keyword_id = ${kid}
          AND is_displaced = FALSE
          AND NOT (pin_id = ANY(${pinIds}))
          AND NOT (
            EXISTS (
              SELECT 1 FROM keyword_ignored_pins kip
              WHERE kip.keyword_id = ${kid}
                AND kip.pin_id = keyword_serp_positions.pin_id
                AND (
                  kip.workspace_id = ${effectiveWorkspaceId}
                  OR EXISTS (SELECT 1 FROM keyword_folder_items kfi_any WHERE kfi_any.keyword_id = ${kid})
                )
            )
            AND NOT EXISTS (
              SELECT 1
              FROM keyword_folder_items kfi_a
              JOIN keyword_folders kf_a ON kf_a.id = kfi_a.folder_id
              WHERE kfi_a.keyword_id = ${kid}
                AND NOT EXISTS (
                  SELECT 1 FROM keyword_ignored_pins kip_a
                  WHERE kip_a.workspace_id = kf_a.workspace_id
                    AND kip_a.keyword_id = ${kid}
                    AND kip_a.pin_id = keyword_serp_positions.pin_id
                )
            )
          );
      `);
    } else if (pinIds.length > 0) {
      console.warn(`[SERP Guard] Crawl returned only ${pinIds.length} pins for ${redactKeyword(keywordRow.keyword, { id: kid })} (Dynamic Threshold: ${minRequiredForEviction}, Expected: ${expectedCount}, Prior Active: ${priorActiveCount}). Displacement skipped.`);
    }
  }

  // Persist BaseSearchResource rankedGuides into canonical `keyword_expansions` (`serp_capsule`)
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

  // Post-SERP Newborn Dual Capture (`workspace_newborn_pins`) at zero extra requests
  if (!isSuspectedIncompleteCrawl && preparedPins.length > 0) {
    txBatch.push(async (db) => {
      const res = await stageSerpNewbornDualCapture(db, {
        workspaceId: effectiveWorkspaceId,
        folderId,
        keywordId: kid,
        keywordText: keywordRow.keyword,
        pins: preparedPins,
        appSettings
      }).catch(() => ({ staged_count: 0 }));
      newbornStagedCount = Number(res?.staged_count || 0);
    });

    // Auto-enroll SERP pins belonging to tracked creators (`auto_serp`)
    const creatorItems = preparedPins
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
        }).catch(() => ({ enrolled_count: 0 }));
        autoEnrolledCreatorPinsCount = Number(enrolled?.enrolled_count || 0);
      });
    }
  }

  txBatch.push((db) => db`
    UPDATE tracked_keywords SET
      top_pin_id = ${topPin && !isSuspectedIncompleteCrawl ? topPin.pinId : (keywordRow.top_pin_id ?? null)},
      top_pin_title = ${topPin && !isSuspectedIncompleteCrawl ? topPin.title : (keywordRow.top_pin_title ?? null)},
      top_pin_image = ${topPin && !isSuspectedIncompleteCrawl ? topPin.imageUrl : (keywordRow.top_pin_image ?? null)},
      avg_daily_velocity = ${finalVelocity},
      last_crawled_at = ${lastCrawledAtVal}::timestamptz,
      crawl_lease_token = CASE WHEN ${skipLeaseRelease} THEN crawl_lease_token ELSE NULL END,
      crawl_lease_until = CASE WHEN ${skipLeaseRelease} THEN crawl_lease_until ELSE NULL END,
      updated_at = NOW(),
      metadata = ${jsonbParam(db, updatedMetadata)}
    WHERE id = ${kid}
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

  return { newbornStagedCount, autoEnrolledCreatorPinsCount };
}

/**
 * Evaluates & auto-seeds qualifying Top-N SERP pins into Related Pins Graph when enabled.
 */
export async function triggerSerpRelatedPinsAutoSeed(sql, {
  workspaceId = 1,
  folderId = null,
  pins = [],
  workspaceRules = {},
  folderRules = {},
  overrideRules = {},
  enableRelatedPins = false
} = {}) {
  try {
    return await autoSeedQualifyingPinsForGraph(sql, {
      workspaceId,
      folderId,
      pins,
      workspaceRules,
      folderRules,
      overrideRules,
      forceTrigger: Boolean(enableRelatedPins),
      sourceType: 'search'
    });
  } catch (err) {
    console.warn('[crawlKeywordSERP] Related Pins auto-seed warning:', err?.message || err);
    return { triggered: false, qualified_count: 0, seeded_count: 0, reused_seeds_count: 0, linked_reused_pins_count: 0, related_pins_status: null };
  }
}
