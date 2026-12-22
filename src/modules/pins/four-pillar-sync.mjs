/**
 * src/modules/pins/four-pillar-sync.mjs
 *
 * Layer L4a Four-Pillar Atomic Sync (`syncPinAcrossAllFourPillars`, `< 190 LOC`).
 * Writes master creative + all 13 canonical UMP columns + 48 telemetry fields +
 * 3-state Day-2 velocity across `universal_master_pins`, `pins_daily_metrics`,
 * and `keyword_serp_positions`, then returns refreshed dossier.
 */

import { isFatalPgSqlError } from '../../db/retry.mjs';
import { toSafePgIsoTimestamp } from '../../domain/pg-payload-guards.mjs';
import { buildCanonicalTombstoneMetadata } from '../../lib/live-pin-sql.mjs';
import { normalizeExactPinUrlForCount } from '../../core/pinterest/urls.mjs';
import { checkPinterestCircuitBreaker, redactSecrets } from '../../http/security-and-response.mjs';
import { reconcileArticleUrlGlobalSaves } from '../../routes/urls-global-saves-guards.mjs';
import { fetchUniversalPinDossier } from './dossier-reader.mjs';
import { ingestPinsBatch } from './repository.mjs';
import { resolveCanonicalDeletedStatus, tombstoneMasterPins } from './tombstone.mjs';
import {
  toIsoDateStr,
  prepareFourPillarSyncInput,
  applyExistingStage1MetaPatch,
  resolveBaselineContext,
  computeFourPillarSyncVelocities
} from './four-pillar-sync-helpers.mjs';

/**
 * Four-Pillar Atomic Sync (`syncPinAcrossAllFourPillars`)
 */
export async function syncPinAcrossAllFourPillars({
  sql = null,
  pinId,
  scrapedPin,
  env = null,
  ctx = null,
  workspaceId = null,
  fetchUniversalPinDossier: injectedFetchUniversalPinDossier = null
}) {
  // [INVARIANT: ATOMIC-TRANSACTION-BUILDER]
  // [INVARIANT: UNIFIED-POSTGRES-SSOT]
  const dbSql = sql;
  const cleanPinId = String(pinId || '').trim();
  if (!cleanPinId) throw new Error('[syncPinAcrossAllFourPillars] pinId is required');
  if (!scrapedPin || typeof scrapedPin !== 'object') throw new Error('[syncPinAcrossAllFourPillars] scrapedPin object is required');
  if (!dbSql) throw new Error('[syncPinAcrossAllFourPillars] sql client is required');

  const fetchUniversalPinDossierFn = injectedFetchUniversalPinDossier || fetchUniversalPinDossier;

  const {
    isConfirmedDeleted,
    isVerifiedPinResource,
    inputPrevDeepDnaCheckedAt,
    inputPrevEmptyAnnotationRetriedAt,
    hasAnnotations,
    newSaves,
    hasExplicitScrapedSaves,
    newRepins,
    newComments,
    newShares,
    totalReactions,
    cleanCreatedAtIso,
    cleanSyncDominantColor,
    syncAnnotations,
    rawMetaToStore,
    metaToStore,
    canonicalUmpFields
  } = prepareFourPillarSyncInput(scrapedPin, cleanPinId);

  const cleanWid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : null;
  const executeFourPillarSync = async (tx) => {
    const targetRows = await tx`
      SELECT
        ksp.keyword_id, COALESCE(ksp.rank_position, ksp.guest_rank_position) AS rank_position, ksp.is_displaced,
        ksp.crawled_at, ksp.updated_at, COALESCE(ksp.last_known_rank, ksp.last_known_guest_rank) AS last_known_rank, ksp.vacuum_opportunity_score,
        ump.save_count, ump.repin_count, ump.is_hydrated, ump.created_at_pinterest,
        ump.daily_save_velocity, ump.delta_repins_24h, ump.daily_repin_velocity,
        ump.last_scraped_at, ump.metadata AS ump_metadata,
        (jsonb_typeof(ump.visual_annotations) = 'array' AND jsonb_array_length(ump.visual_annotations) > 0) AS ump_has_anns
      FROM keyword_serp_positions ksp
      LEFT JOIN universal_master_pins ump ON ump.pin_id = ksp.pin_id
      WHERE ksp.pin_id = ${cleanPinId}
        AND (${cleanWid}::int IS NULL OR ksp.workspace_id = ${cleanWid})
        AND ksp.is_displaced = FALSE
        AND (ksp.rank_position IS NOT NULL OR ksp.guest_rank_position IS NOT NULL);
    `;

    const displacedRows = await tx`
      SELECT
        ksp.keyword_id, COALESCE(ksp.last_known_rank, ksp.last_known_guest_rank) AS last_known_rank, ksp.displaced_date, ksp.vacuum_opportunity_score, ksp.updated_at,
        ump.save_count, ump.repin_count, ump.is_hydrated, ump.created_at_pinterest,
        ump.daily_save_velocity, ump.delta_repins_24h, ump.daily_repin_velocity,
        ump.last_scraped_at, ump.metadata AS ump_metadata,
        (jsonb_typeof(ump.visual_annotations) = 'array' AND jsonb_array_length(ump.visual_annotations) > 0) AS ump_has_anns
      FROM keyword_serp_positions ksp
      LEFT JOIN universal_master_pins ump ON ump.pin_id = ksp.pin_id
      WHERE ksp.pin_id = ${cleanPinId}
        AND (${cleanWid}::int IS NULL OR ksp.workspace_id = ${cleanWid})
        AND ksp.is_displaced = TRUE;
    `;

    let existingUmpMeta = targetRows[0]?.ump_metadata || displacedRows[0]?.ump_metadata || null;
    let hadExistingAnns = Boolean(targetRows[0]?.ump_has_anns || displacedRows[0]?.ump_has_anns);
    if (!existingUmpMeta && (isVerifiedPinResource || isConfirmedDeleted)) {
      const [existingUmpRow] = await tx`
        SELECT metadata, (jsonb_typeof(visual_annotations) = 'array' AND jsonb_array_length(visual_annotations) > 0) AS has_existing_anns
        FROM universal_master_pins
        WHERE pin_id = ${cleanPinId}
        LIMIT 1;
      `;
      existingUmpMeta = existingUmpRow?.metadata || null;
      hadExistingAnns = hadExistingAnns || existingUmpRow?.has_existing_anns === true;
    }
    let parsedExistingMeta = existingUmpMeta;
    if (typeof parsedExistingMeta === 'string') {
      try { parsedExistingMeta = JSON.parse(parsedExistingMeta); } catch (_) { parsedExistingMeta = null; }
    }
    const existingMetaObj = (parsedExistingMeta && typeof parsedExistingMeta === 'object' && !Array.isArray(parsedExistingMeta))
      ? parsedExistingMeta
      : null;

    const nowDate = new Date();
    const nowIso = nowDate.toISOString();
    let finalMetaToStore = applyExistingStage1MetaPatch(metaToStore, {
      existingMeta: existingMetaObj,
      inputPrevDeepDnaCheckedAt,
      inputPrevEmptyAnnotationRetriedAt,
      isVerifiedPinResource,
      isConfirmedDeleted,
      hasAnnotations: hasAnnotations || hadExistingAnns,
      nowIso
    });
    let resolvedDeletedStatus = 'archived_404';
    let resolvedDeletedAt = null;
    if (isConfirmedDeleted) {
      resolvedDeletedStatus = resolveCanonicalDeletedStatus(scrapedPin, {
        prevStatus: existingMetaObj?.deleted_status ?? existingMetaObj?.status
      });
      const existingDelAt = toSafePgIsoTimestamp(existingMetaObj?.deleted_at) || '';
      const inputDelAt = toSafePgIsoTimestamp(finalMetaToStore?.deleted_at) || '';
      resolvedDeletedAt = existingDelAt || inputDelAt || nowIso;
      finalMetaToStore = buildCanonicalTombstoneMetadata(
        { ...finalMetaToStore, deleted_at: resolvedDeletedAt },
        nowIso,
        { deletedStatus: resolvedDeletedStatus }
      );
    }

    const priorShardMetrics = await tx`
      SELECT recorded_date::text AS snapshot_date, is_hydrated, save_count, repin_count, comment_count, share_count, reaction_count, daily_save_velocity, daily_repin_velocity, updated_at
      FROM pins_daily_metrics
      WHERE pin_id = ${cleanPinId}
      ORDER BY recorded_date DESC
      LIMIT 3;
    `;

    // [INVARIANT: UTC-MIDNIGHT-NORMALIZED-VELOCITY] 3-State Hydration vs Organic Zero-Save Parity
    const todayUtcStr = nowDate.toISOString().slice(0, 10);
    const todayShardRow = priorShardMetrics.find((m) => toIsoDateStr(m.snapshot_date) === todayUtcStr) || null;
    const priorDayShardRow = priorShardMetrics.find((m) => {
      const dStr = toIsoDateStr(m.snapshot_date);
      return dStr && dStr < todayUtcStr;
    }) || null;

    const { baselineSaves, baselineDate, baselineIsHydrated, baselineRepins } = resolveBaselineContext({
      priorDayShardRow, todayShardRow, targetRows, displacedRows, todayUtcStr
    });

    const { syncVelocityVal, syncSavesDelta, syncRepinVelocity, syncRepinsDelta } = computeFourPillarSyncVelocities({
      nowDate,
      todayUtcStr,
      baselineSaves,
      baselineDate,
      baselineIsHydrated,
      baselineRepins,
      newSaves,
      hasExplicitScrapedSaves,
      newRepins,
      cleanCreatedAtIso,
      targetRows,
      displacedRows
    });

    await ingestPinsBatch(tx, [{
      pin_id: cleanPinId,
      creator_username: scrapedPin.creator_username || scrapedPin.pinner_username || '',
      board_id: scrapedPin.board_id || scrapedPin.board?.id || null,
      board_name: scrapedPin.board_name || '',
      title: scrapedPin.title || '',
      domain: scrapedPin.domain || '',
      destination_url: scrapedPin.link || scrapedPin.destination_url || '',
      image_url: scrapedPin.image_url || '',
      description: scrapedPin.description || '',
      alt_text: scrapedPin.alt_text || scrapedPin.seo_title || '',
      dominant_color: cleanSyncDominantColor,
      visual_annotations: syncAnnotations,
      created_at_pinterest: cleanCreatedAtIso,
      save_count: newSaves,
      repin_count: newRepins,
      has_explicit_saves: newSaves !== null,
      has_explicit_repins: newRepins !== null,
      comment_count: newComments,
      share_count: newShares,
      reaction_count: totalReactions,
      is_hydrated: hasExplicitScrapedSaves || newSaves !== null,
      daily_save_velocity: isConfirmedDeleted ? null : syncVelocityVal,
      daily_repin_velocity: isConfirmedDeleted ? null : syncRepinVelocity,
      delta_saves_24h: isConfirmedDeleted ? null : syncSavesDelta,
      delta_repins_24h: isConfirmedDeleted ? null : syncRepinsDelta,
      is_product: Boolean(rawMetaToStore.is_product),
      is_video: Boolean(rawMetaToStore.is_video),
      creation_method: rawMetaToStore.creation_method,
      image_signature: rawMetaToStore.image_signature || null,
      ...canonicalUmpFields,
      ...(typeof scrapedPin.has_explicit_repin_flag === 'boolean' ? { has_explicit_repin_flag: scrapedPin.has_explicit_repin_flag } : {}),
      ...(isConfirmedDeleted
        ? {
            gains_5d: null,
            gains_7d: null,
            gains_10d: null,
            gains_15d: null,
            is_deleted: true,
            deleted_status: resolvedDeletedStatus,
            deleted_at: resolvedDeletedAt
          }
        : {}),
      was_live_scraped: isConfirmedDeleted ? true : newSaves !== null,
      metadata: finalMetaToStore
    }], {
      inTransaction: true,
      skipSerpUpsert: true,
      pillar: 'live_sync',
      isLiveSync: true
    });

    if (isConfirmedDeleted) {
      await tombstoneMasterPins(
        tx,
        { pin_id: cleanPinId, deleted_status: resolvedDeletedStatus, deleted_at: resolvedDeletedAt },
        { inTransaction: true, displaceSerp: false }
      );
    }

    return isConfirmedDeleted ? null : syncVelocityVal;
  };

  const syncVelocity = typeof dbSql.begin === 'function'
    ? await dbSql.begin(executeFourPillarSync)
    : (typeof dbSql.transaction === 'function'
      ? await dbSql.transaction(executeFourPillarSync)
      : await executeFourPillarSync(dbSql));

  // Reconcile exact outbound URL & article-level Pinterest URL saves (non-fatal, api CB gated)
  const rawOutboundUrl = scrapedPin.link || scrapedPin.destination_url || canonicalUmpFields.destination_url || '';
  const exactOutboundUrl = !canonicalUmpFields.is_linkless ? normalizeExactPinUrlForCount(rawOutboundUrl) : '';
  if (!isConfirmedDeleted && exactOutboundUrl) {
    try {
      const apiCb = await checkPinterestCircuitBreaker(env, 'api');
      if (!apiCb?.active) {
        await reconcileArticleUrlGlobalSaves(dbSql, exactOutboundUrl, {
          persist: true,
          timeoutMs: 5000,
          workspaceId: cleanWid
        });
      }
    } catch (err) {
      if (isFatalPgSqlError(err)) throw err;
      console.warn(
        `[four-pillar-sync] Non-fatal url_global_saves reconciliation failed for pin ${cleanPinId}:`,
        redactSecrets(err?.message || String(err))
      );
    }
  }

  const refreshedDossier = await fetchUniversalPinDossierFn({
    sql: dbSql,
    pinId: cleanPinId,
    workspaceId,
    ctx,
    env,
    bypassCache: true
  });

  return {
    success: true,
    synced: true,
    pin_id: cleanPinId,
    syncVelocity,
    dossier: refreshedDossier
  };
}
