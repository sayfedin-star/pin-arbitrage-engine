/**
 * src/modules/pins/four-pillar-sync.mjs
 *
 * Layer L3 Four-Pillar Atomic Sync (`syncPinAcrossAllFourPillars`).
 * Writes master creative + all 13 canonical UMP columns + 48 telemetry fields +
 * 3-state Day-2 velocity across `universal_master_pins`, `pins_daily_metrics`,
 * `keyword_serp_positions`, and `newborn_candidates`, then returns refreshed dossier.
 */

import { calculateDailyVelocity, isRepinHydrationJump, detectHydrationJump } from '../../lib/math.mjs';
import { sanitizeVisualAnnotations } from '../../domain/pin-intelligence.mjs';
import { normalizeCanonicalCreationMethod } from '../../domain/normalizers.mjs';
import { fetchUniversalPinDossier } from './dossier-reader.mjs';
import { jsonbParam } from '../../db/client.mjs';
import { ingestPinsBatch } from './batch-writer.mjs';
import { extractCanonicalUmpFields, safeParseIsoTimestamp } from './ingest-normalizer.mjs';

function parseOptionalNonNegNum(val) {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  return Number.isFinite(n) ? Math.max(0, n) : null;
}

function toIsoDateStr(val) {
  if (!val) return null;
  if (val instanceof Date) return isNaN(val.getTime()) ? null : val.toISOString().slice(0, 10);
  const d = new Date(val);
  return isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
}

function buildSyncMetadataPayload(scrapedPin, canonicalSyncMethod, isCarousel, syncAnnotations, cleanLinkedAnnotations) {
  const rawMetaToStore = {
    alt_text: scrapedPin.alt_text || scrapedPin.seo_title || '',
    description: scrapedPin.description || '',
    board_name: scrapedPin.board_name || '',
    creation_method: canonicalSyncMethod,
    method: canonicalSyncMethod,
    is_carousel: isCarousel,
    created_at_pinterest: scrapedPin.created_at_pinterest || scrapedPin.created_at || '',
    is_repin: typeof scrapedPin.is_repin === 'boolean' ? scrapedPin.is_repin : (typeof scrapedPin.isRepin === 'boolean' ? scrapedPin.isRepin : null),
    origin_pinner: scrapedPin.origin_pinner || null,
    domain_official_user: scrapedPin.domain_official_user || null,
    creator_is_verified_merchant: Boolean(scrapedPin.creator_is_verified_merchant),
    has_affiliate_redirect: Boolean(scrapedPin.has_affiliate_redirect || scrapedPin.affiliate_link || scrapedPin.is_affiliate),
    affiliate_networks: Array.isArray(scrapedPin.affiliate_networks) ? scrapedPin.affiliate_networks : [],
    utm_source: scrapedPin.utm_source || null,
    utm_medium: scrapedPin.utm_medium || null,
    utm_campaign: scrapedPin.utm_campaign || null,
    utm_content: scrapedPin.utm_content || null,
    // [INVARIANT: 48-FIELD-AFFILIATE-PRESERVATION] Preserve affiliate & tracking links without stripping
    utm_link: scrapedPin.utm_link || scrapedPin.utmLink || null,
    tracked_link: scrapedPin.tracked_link || scrapedPin.trackedLink || null,
    is_fresh_angle: Boolean(scrapedPin.is_fresh_angle),
    // [INVARIANT: GUEST-AUDIENCE-EXTRACTION]
    creator_followers: scrapedPin.creator_followers ?? scrapedPin.pinner?.follower_count ?? null,
    pinner: scrapedPin.pinner || null,
    closeupUnifiedAttribution: scrapedPin.closeupUnifiedAttribution || null,
    closeup_attribution: scrapedPin.closeup_attribution || null,
    link_domain: scrapedPin.link_domain || scrapedPin.domain || null,
    shopping_flags: Array.isArray(scrapedPin.shopping_flags) ? scrapedPin.shopping_flags : [],
    // [INVARIANT: 48-FIELD-TELEMETRY-PRESERVATION] Complete SEO, canonical, visual, and shopping telemetry (L-07)
    seo_title: scrapedPin.seo_title || scrapedPin.alt_text || '',
    seo_description: scrapedPin.seo_description || scrapedPin.description || '',
    seo_canonical_url: scrapedPin.seo_canonical_url || scrapedPin.canonical_url || '',
    canonical_pin_id: scrapedPin.canonical_pin_id || scrapedPin.canonicalPinId || '',
    seo_related_interests: Array.isArray(scrapedPin.seo_related_interests) ? scrapedPin.seo_related_interests : (scrapedPin.related_interests || []),
    rich_metadata: scrapedPin.rich_metadata || scrapedPin.richMetadata || null,
    image_signature: scrapedPin.image_signature || scrapedPin.imageSignature || null,
    image_dimensions: scrapedPin.image_dimensions || scrapedPin.imageDimensions || (scrapedPin.width && scrapedPin.height ? { width: scrapedPin.width, height: scrapedPin.height } : null),
    seo_noindex_reason: scrapedPin.seo_noindex_reason || null,
    is_go_linkless: Boolean(scrapedPin.is_go_linkless || scrapedPin.isGoLinkless || scrapedPin.is_linkless),
    category_breadcrumbs: Array.isArray(scrapedPin.category_breadcrumbs) ? scrapedPin.category_breadcrumbs : (scrapedPin.breadcrumbs || []),
    board_pin_count: scrapedPin.board_pin_count ?? scrapedPin.boardPinCount ?? null,
    visual_objects: Array.isArray(scrapedPin.visual_objects) ? scrapedPin.visual_objects : (scrapedPin.visualObjects || []),
    reactions: scrapedPin.reactions && typeof scrapedPin.reactions === 'object' ? scrapedPin.reactions : null,
    origin_pinner_followers: scrapedPin.origin_pinner_followers ?? scrapedPin.origin_pinner?.follower_count ?? null,
    is_product: Boolean(scrapedPin.is_product || scrapedPin.isProduct || (Array.isArray(scrapedPin.shopping_flags) && scrapedPin.shopping_flags.includes('is_product'))),
    is_video: Boolean(scrapedPin.is_video || scrapedPin.isVideo || scrapedPin.video_url),
    shopping_data: scrapedPin.shopping_data || scrapedPin.shoppingData || null
  };

  const metaToStore = {};
  for (const [k, v] of Object.entries(rawMetaToStore)) {
    if (v === null || v === undefined || v === '') continue;
    if (Array.isArray(v) && v.length === 0) continue;
    if (typeof v === 'object' && Object.keys(v).length === 0) continue;
    metaToStore[k] = v;
  }

  if (syncAnnotations.length > 0) metaToStore.visual_annotations = syncAnnotations;
  if (cleanLinkedAnnotations.length > 0) metaToStore.annotations_with_links = cleanLinkedAnnotations;
  metaToStore.deep_dna_checked_at = new Date().toISOString();

  return { rawMetaToStore, metaToStore };
}

function resolveBaselineContext({ priorDayShardRow, todayShardRow, targetRows, displacedRows, todayUtcStr }) {
  let baselineSaves = null;
  let baselineDate = null;
  let baselineIsHydrated = undefined;
  let baselineRepins = null;

  if (priorDayShardRow) {
    baselineSaves = parseOptionalNonNegNum(priorDayShardRow.save_count);
    baselineDate = priorDayShardRow.snapshot_date;
    baselineIsHydrated = priorDayShardRow.is_hydrated === false ? false : (priorDayShardRow.is_hydrated === true ? true : undefined);
    baselineRepins = parseOptionalNonNegNum(priorDayShardRow.repin_count);
  } else if (targetRows.length > 0) {
    const priorCrawlRow = targetRows.find((r) => {
      const cIso = toIsoDateStr(r.crawled_at || r.updated_at || r.last_scraped_at);
      return cIso && cIso < todayUtcStr && r.save_count !== null && r.save_count !== undefined && Number.isFinite(Number(r.save_count));
    });
    const r0 = priorCrawlRow || targetRows[0];
    baselineSaves = parseOptionalNonNegNum(r0.save_count);
    baselineDate = r0.crawled_at || r0.last_scraped_at || r0.updated_at || null;
    baselineIsHydrated = r0.is_hydrated === false ? false : (r0.is_hydrated === true ? true : undefined);
    baselineRepins = parseOptionalNonNegNum(r0.repin_count);
  } else if (displacedRows.length > 0) {
    const d0 = displacedRows[0];
    baselineSaves = parseOptionalNonNegNum(d0.save_count);
    baselineDate = d0.displaced_date || d0.updated_at || d0.last_scraped_at || null;
    baselineIsHydrated = d0.is_hydrated === false ? false : (d0.is_hydrated === true ? true : undefined);
    baselineRepins = parseOptionalNonNegNum(d0.repin_count);
  } else if (todayShardRow) {
    baselineSaves = parseOptionalNonNegNum(todayShardRow.save_count);
    baselineDate = todayShardRow.snapshot_date;
    baselineIsHydrated = todayShardRow.is_hydrated === false ? false : (todayShardRow.is_hydrated === true ? true : undefined);
    baselineRepins = parseOptionalNonNegNum(todayShardRow.repin_count);
  }

  return { baselineSaves, baselineDate, baselineIsHydrated, baselineRepins };
}

/**
 * Four-Pillar Atomic Sync (`syncPinAcrossAllFourPillars`)
 */
export async function syncPinAcrossAllFourPillars({
  sql = null,
  hubSql = null,
  pinId,
  scrapedPin,
  env = null,
  ctx = null,
  workspaceId = null,
  fetchUniversalPinDossier: injectedFetchUniversalPinDossier = null
}) {
  // [INVARIANT: ATOMIC-TRANSACTION-BUILDER]
  // [INVARIANT: UNIFIED-POSTGRES-SSOT]
  const dbSql = sql || hubSql;
  const cleanPinId = String(pinId || '').trim();
  if (!cleanPinId) throw new Error('[syncPinAcrossAllFourPillars] pinId is required');
  if (!scrapedPin || typeof scrapedPin !== 'object') throw new Error('[syncPinAcrossAllFourPillars] scrapedPin object is required');
  if (!dbSql) throw new Error('[syncPinAcrossAllFourPillars] sql client is required');

  const fetchUniversalPinDossierFn = injectedFetchUniversalPinDossier || fetchUniversalPinDossier;

  // 1. Normalize and sanitize numeric metrics (Anti-NaN Protection)
  const rawSaves = (scrapedPin.saves !== undefined && scrapedPin.saves !== null)
    ? scrapedPin.saves
    : ((scrapedPin.save_count !== undefined && scrapedPin.save_count !== null) ? scrapedPin.save_count : null);
  const isUnhydratedSaves = (rawSaves === null || rawSaves === undefined || rawSaves === '')
    || (scrapedPin.has_explicit_saves === false && Number(rawSaves || 0) === 0);
  const newSaves = (!isUnhydratedSaves && Number.isFinite(Number(rawSaves))) ? Math.max(0, Number(rawSaves)) : null;
  const hasExplicitScrapedSaves = Boolean(scrapedPin.has_explicit_saves) || (newSaves !== null && newSaves > 0);

  const rawRepins = (scrapedPin.repins !== undefined && scrapedPin.repins !== null)
    ? scrapedPin.repins
    : ((scrapedPin.repin_count !== undefined && scrapedPin.repin_count !== null) ? scrapedPin.repin_count : null);
  const isUnhydratedRepins = (rawRepins === null || rawRepins === undefined || rawRepins === '')
    || (scrapedPin.has_explicit_repins === false && Number(rawRepins || 0) === 0)
    || (scrapedPin.has_explicit_saves === false && Number(rawRepins || 0) === 0);
  const newRepins = (!isUnhydratedRepins && Number.isFinite(Number(rawRepins))) ? Math.max(0, Number(rawRepins)) : null;

  const newComments = parseOptionalNonNegNum(scrapedPin.comments ?? scrapedPin.comment_count);
  const newShares = parseOptionalNonNegNum(scrapedPin.share_count ?? scrapedPin.shares);
  const totalReactions = Number(
    scrapedPin.total_reaction_count ??
    (scrapedPin.reactions && typeof scrapedPin.reactions === 'object'
      ? Object.values(scrapedPin.reactions).reduce((acc, v) => acc + (Number(v) || 0), 0)
      : 0)
  );

  // 2. Prepare sanitized metadata, annotations, and all 13 canonical UMP columns
  const isCarousel = Boolean(
    scrapedPin.is_carousel || scrapedPin.isCarousel || scrapedPin.method === 'carousel' || scrapedPin.creation_method === 'carousel'
  );
  const canonicalSyncMethod = isCarousel
    ? 'carousel'
    : normalizeCanonicalCreationMethod(scrapedPin.creation_method || scrapedPin.method || 'pinterest_platform', { isHydrated: true });

  const cleanCreatedAtIso = safeParseIsoTimestamp(scrapedPin.created_at_pinterest || scrapedPin.created_at);
  const rawColor = String(scrapedPin.dominant_color || scrapedPin.dominantColor || '').trim();
  const cleanSyncDominantColor = (!rawColor || rawColor.toLowerCase() === '#888888') ? null : rawColor;

  const rawLinkedAnnotations = Array.isArray(scrapedPin.annotations_with_links) && scrapedPin.annotations_with_links.length > 0
    ? scrapedPin.annotations_with_links
    : (Array.isArray(scrapedPin.annotations) ? scrapedPin.annotations.filter((a) => a && typeof a === 'object' && (a.url || a.idea_id)) : []);
  const cleanLinkedAnnotations = rawLinkedAnnotations
    .map((a) => ({
      name: typeof a?.name === 'string' ? a.name.trim() : '',
      idea_id: a?.idea_id ? String(a.idea_id).trim() : null,
      url: typeof a?.url === 'string' && a.url.trim() ? a.url.trim() : null
    }))
    .filter((a) => a.name.length >= 2 && !/^\[object\s+object\]$/i.test(a.name))
    .slice(0, 15);

  const mappedAnnotations = sanitizeVisualAnnotations(
    (scrapedPin.has_linked_annotations && Array.isArray(scrapedPin.annotations) && scrapedPin.annotations.length > 0)
      ? scrapedPin.annotations
      : (Array.isArray(scrapedPin.visual_annotations) && scrapedPin.visual_annotations.length > 0
        ? scrapedPin.visual_annotations
        : scrapedPin.annotations),
    { maxItems: 15 }
  );
  const syncAnnotations = mappedAnnotations.length > 0
    ? mappedAnnotations
    : sanitizeVisualAnnotations(scrapedPin.visual_style_tags, { maxItems: 15 });

  const { rawMetaToStore, metaToStore } = buildSyncMetadataPayload(
    scrapedPin, canonicalSyncMethod, isCarousel, syncAnnotations, cleanLinkedAnnotations
  );
  const canonicalUmpFields = extractCanonicalUmpFields(scrapedPin, metaToStore, {
    pinId: cleanPinId,
    createdAtIso: cleanCreatedAtIso
  });

  // 3. Atomic transaction: read prior baselines -> delegate master + daily metrics to ingestPinsBatch -> sync Pillar 4
  const executeFourPillarSync = async (tx) => {
    const targetRows = await tx`
      SELECT
        ksp.keyword_id, ksp.rank_position, ksp.is_displaced,
        ksp.crawled_at, ksp.updated_at, ksp.last_known_rank, ksp.vacuum_opportunity_score,
        ump.save_count, ump.repin_count, ump.is_hydrated, ump.created_at_pinterest,
        ump.daily_save_velocity, ump.delta_repins_24h, ump.daily_repin_velocity,
        ump.last_scraped_at
      FROM keyword_serp_positions ksp
      LEFT JOIN universal_master_pins ump ON ump.pin_id = ksp.pin_id
      WHERE ksp.pin_id = ${cleanPinId}
        AND ksp.is_displaced = FALSE
        AND ksp.rank_position IS NOT NULL;
    `;

    const displacedRows = await tx`
      SELECT
        ksp.keyword_id, ksp.last_known_rank, ksp.displaced_date, ksp.vacuum_opportunity_score, ksp.updated_at,
        ump.save_count, ump.repin_count, ump.is_hydrated, ump.created_at_pinterest,
        ump.daily_save_velocity, ump.delta_repins_24h, ump.daily_repin_velocity,
        ump.last_scraped_at
      FROM keyword_serp_positions ksp
      LEFT JOIN universal_master_pins ump ON ump.pin_id = ksp.pin_id
      WHERE ksp.pin_id = ${cleanPinId}
        AND ksp.is_displaced = TRUE;
    `;

    const priorShardMetrics = await tx`
      SELECT recorded_date::text AS snapshot_date, is_hydrated, save_count, repin_count, comment_count, share_count, reaction_count, daily_save_velocity, daily_repin_velocity, updated_at
      FROM pins_daily_metrics
      WHERE pin_id = ${cleanPinId}
      ORDER BY recorded_date DESC
      LIMIT 3;
    `;

    // [INVARIANT: UTC-MIDNIGHT-NORMALIZED-VELOCITY] 3-State Hydration vs Organic Zero-Save Parity
    const nowDate = new Date();
    const todayUtcStr = nowDate.toISOString().slice(0, 10);
    const todayShardRow = priorShardMetrics.find((m) => toIsoDateStr(m.snapshot_date) === todayUtcStr) || null;
    const priorDayShardRow = priorShardMetrics.find((m) => {
      const dStr = toIsoDateStr(m.snapshot_date);
      return dStr && dStr < todayUtcStr;
    }) || null;

    const { baselineSaves, baselineDate, baselineIsHydrated, baselineRepins } = resolveBaselineContext({
      priorDayShardRow, todayShardRow, targetRows, displacedRows, todayUtcStr
    });

    const baselineDateIso = toIsoDateStr(baselineDate);
    const hasPriorDayBaseline = Boolean(baselineDateIso && baselineDateIso < todayUtcStr);
    const daysElapsed = hasPriorDayBaseline
      ? Math.max(1, Math.round((Date.parse(`${todayUtcStr}T00:00:00Z`) - Date.parse(`${baselineDateIso}T00:00:00Z`)) / 86400000))
      : 1;

    const resolvedCreatedAtIso = cleanCreatedAtIso
      || safeParseIsoTimestamp(targetRows[0]?.created_at_pinterest || displacedRows[0]?.created_at_pinterest);
    const pinAgeDays = resolvedCreatedAtIso
      ? Math.max(0, (nowDate.getTime() - Date.parse(resolvedCreatedAtIso)) / 86400000)
      : null;

    const isUnhydratedBaseline = hasPriorDayBaseline && (baselineSaves === null || baselineIsHydrated === false);
    const jumpDetected = detectHydrationJump({
      currentSaves: newSaves,
      baselineSaves,
      currentRepins: newRepins,
      baselineRepins,
      baselineIsHydrated,
      elapsedDays: hasPriorDayBaseline ? daysElapsed : 0,
      pinAgeDays,
      pinCreatedAt: resolvedCreatedAtIso,
      currentDate: nowDate
    });
    const computedVelocity = jumpDetected
      ? 0
      : calculateDailyVelocity({
          currentSaves: newSaves,
          baselineSaves,
          currentRepins: newRepins,
          baselineRepins,
          baselineIsHydrated,
          pinAgeDays,
          pinCreatedAt: resolvedCreatedAtIso,
          currentDate: nowDate,
          baselineDate
        });

    const repinJumpDetected = jumpDetected || isRepinHydrationJump(
      { save_count: baselineSaves, repin_count: baselineRepins, is_hydrated: baselineIsHydrated },
      { save_count: newSaves, repin_count: newRepins },
      { prevIsHydrated: baselineIsHydrated, elapsedDays: hasPriorDayBaseline ? daysElapsed : 0, pinAgeDays, pinCreatedAt: resolvedCreatedAtIso }
    );
    const rawRepinDelta = (repinJumpDetected || newRepins === null || baselineRepins === null) ? 0 : Math.max(0, newRepins - baselineRepins);
    const dailyRepinVelocityFromBaseline = Math.min(25000, Math.round((rawRepinDelta / daysElapsed) * 100) / 100);
    const dailyRepinDeltaFromBaseline = Math.min(25000, Math.round(rawRepinDelta / daysElapsed));

    const syncVelocityVal = (newSaves === null || !hasPriorDayBaseline)
      ? null
      : (jumpDetected
        ? 0
        : ((hasExplicitScrapedSaves && baselineSaves !== null && baselineSaves > 0 && newSaves < baselineSaves)
          ? 0
          : computedVelocity));
    const syncSavesDelta = (syncVelocityVal === null || isUnhydratedBaseline)
      ? null
      : Math.round(syncVelocityVal);
    const syncRepinVelocity = (newRepins === null || !hasPriorDayBaseline)
      ? null
      : (repinJumpDetected ? 0 : dailyRepinVelocityFromBaseline);
    const syncRepinsDelta = (newRepins === null || !hasPriorDayBaseline || isUnhydratedBaseline)
      ? null
      : (repinJumpDetected ? 0 : dailyRepinDeltaFromBaseline);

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
      daily_save_velocity: syncVelocityVal,
      daily_repin_velocity: syncRepinVelocity,
      delta_saves_24h: syncSavesDelta,
      delta_repins_24h: syncRepinsDelta,
      is_product: Boolean(rawMetaToStore.is_product),
      is_video: Boolean(rawMetaToStore.is_video),
      creation_method: rawMetaToStore.creation_method,
      image_signature: rawMetaToStore.image_signature || null,
      ...canonicalUmpFields,
      ...(typeof scrapedPin.has_explicit_repin_flag === 'boolean' ? { has_explicit_repin_flag: scrapedPin.has_explicit_repin_flag } : {}),
      was_live_scraped: true,
      metadata: metaToStore
    }], {
      inTransaction: true,
      skipSerpUpsert: true,
      pillar: 'live_sync',
      isLiveSync: true
    });

    // Pillar 4 Bidirectional Sync: keep newborn_candidates aligned on Live Deep Sync
    const ncVisualArr = cleanLinkedAnnotations.length > 0 ? cleanLinkedAnnotations : syncAnnotations;
    const hasNcVisual = Array.isArray(ncVisualArr) && ncVisualArr.length > 0;
    const useNcSavepoint = typeof tx?.unsafe === 'function';
    try {
      if (useNcSavepoint) await tx.unsafe('SAVEPOINT sp_sync_newborn_candidate');
      await tx`
        UPDATE public.newborn_candidates
        SET
          save_count = CASE WHEN ${newSaves}::bigint IS NOT NULL THEN ${newSaves}::bigint ELSE save_count END,
          repin_count = CASE WHEN ${newRepins}::bigint IS NOT NULL THEN ${newRepins}::bigint ELSE repin_count END,
          comment_count = CASE WHEN ${newComments}::int IS NOT NULL THEN ${newComments}::int ELSE comment_count END,
          share_count = CASE WHEN ${newShares}::int IS NOT NULL THEN ${newShares}::int ELSE share_count END,
          reaction_count = CASE WHEN ${totalReactions}::int IS NOT NULL AND ${totalReactions}::int >= 0 THEN ${totalReactions}::int ELSE reaction_count END,
          visual_annotations = CASE WHEN ${hasNcVisual} THEN ${jsonbParam(tx, hasNcVisual ? ncVisualArr : [])} ELSE visual_annotations END,
          raw_creation_method = CASE
            WHEN NULLIF(btrim(${canonicalSyncMethod}), '') IS NOT NULL
              AND (raw_creation_method IS NULL OR btrim(raw_creation_method) = ''
                OR LOWER(btrim(raw_creation_method)) IN ('organic_pin', 'unhydrated_stub', 'pinterest_platform')
                OR LOWER(btrim(${canonicalSyncMethod})) NOT IN ('pinterest_platform', 'unhydrated_stub'))
            THEN ${canonicalSyncMethod}
            ELSE raw_creation_method
          END,
          created_at_pinterest = COALESCE(${cleanCreatedAtIso}::timestamptz, created_at_pinterest),
          is_hydrated = CASE WHEN ${hasExplicitScrapedSaves || newSaves !== null}::boolean THEN TRUE ELSE is_hydrated END,
          updated_at = NOW()
        WHERE pin_id = ${cleanPinId};
      `;
      if (useNcSavepoint) await tx.unsafe('RELEASE SAVEPOINT sp_sync_newborn_candidate');
    } catch (ncSyncErr) {
      if (useNcSavepoint) {
        try { await tx.unsafe('ROLLBACK TO SAVEPOINT sp_sync_newborn_candidate'); } catch (_) {}
      }
      console.warn(`[PinRepository.syncPinAcrossAllFourPillars] Pillar 4 newborn_candidates sync warning for ${cleanPinId}:`, ncSyncErr?.message || ncSyncErr);
    }

    return syncVelocityVal;
  };

  const syncVelocity = typeof dbSql.begin === 'function'
    ? await dbSql.begin(executeFourPillarSync)
    : (typeof dbSql.transaction === 'function'
      ? await dbSql.transaction(executeFourPillarSync)
      : await executeFourPillarSync(dbSql));

  const refreshedDossier = await fetchUniversalPinDossierFn({ sql: dbSql, pinId: cleanPinId, workspaceId, ctx, env, bypassEdgeCache: true });

  return {
    success: true,
    synced: true,
    pin_id: cleanPinId,
    syncVelocity,
    dossier: refreshedDossier
  };
}
