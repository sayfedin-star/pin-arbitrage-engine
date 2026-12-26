/**
 * src/modules/pins/dossier-builder-helpers.mjs
 *
 * Extracted master-record/SERP synthesis, velocity gating, related-pins envelope,
 * and trajectory post-processing helpers for `src/modules/pins/dossier-builder.mjs` (`< 260 LOC`).
 */

import { isPinTombstoned } from '../../lib/live-pin-sql.mjs';
import {
  MAX_24H_VELOCITY_STALENESS_DAYS,
  ROLLING_GAINS_7D_MIN_SPAN_DAYS
} from '../../lib/hydration-sql.mjs';
import { normalizePinterestUsername, toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { MAX_VISUAL_ANNOTATION_TAGS } from '../../domain/pin-intelligence-titles.mjs';
import { isTrueIdeaPin, hasValidVideoSignal } from '../../domain/pin-format.mjs';
import {
  decodeWireTextOnce,
  isWireDecoded,
  markWireDecoded,
  sanitizeDestinationUrl,
  sanitizeHttpUrl
} from '../../domain/wire-sanitizer.mjs';
import {
  decodeOptionalText,
  formatUtcDate,
  repoSafeIsoDate,
  normalizeMetadata,
  sanitizeDossierSnapMeta,
  normalizeVisualAnnotations,
  resolveBestCanonicalMethod,
  synthesizeCanonicalMasterRecord
} from './dossier-normalizers.mjs';
import { projectCanonicalDailyRow } from './dossier-trajectory.mjs';
import { buildEmptyRelatedPinsContext } from './dossier-related.mjs';
import {
  diffUtcDaysStr,
  buildPostAnchorDailySeries,
  compute24hSaveAndRepinVelocities,
  computeSaveWindowGain
} from './dossier-velocity-helpers.mjs';

export function resolveLatestSerpCrawledAt(hubSerpRows = []) {
  let maxMs = -Infinity;
  let bestIso = null;
  for (const sr of (Array.isArray(hubSerpRows) ? hubSerpRows : [])) {
    for (const raw of [sr?.crawled_at, sr?.auth_last_seen_at, sr?.guest_last_seen_at]) {
      const iso = repoSafeIsoDate(raw);
      if (!iso) continue;
      const ms = Date.parse(iso);
      if (Number.isFinite(ms) && ms > maxMs) {
        maxMs = ms;
        bestIso = iso;
      }
    }
  }
  return bestIso;
}

function parseRangeDays(range) {
  if (!range || String(range).trim().toLowerCase() === 'all') return null;
  const match = String(range).trim().toLowerCase().match(/^(\d{1,3})d?$/);
  if (!match) return null;
  const days = Number.parseInt(match[1], 10);
  return Number.isInteger(days) && days > 0 ? days : null;
}

function sliceDailyRowsByRange(dailyRows, rangeDays) {
  if (!rangeDays || !Array.isArray(dailyRows) || dailyRows.length === 0) return dailyRows;
  const keptDates = new Set();
  const out = [];
  for (const row of dailyRows) {
    const dayKey = String(row?.snapshot_date || '').slice(0, 10);
    if (dayKey) {
      if (!keptDates.has(dayKey) && keptDates.size >= rangeDays) break;
      keptDates.add(dayKey);
    }
    out.push(row);
  }
  return out;
}

export function resolveDossierMasterAndSerp({ pin, serpRows, newbornContextRow, cleanPinId }) {
  let masterRecord = synthesizeCanonicalMasterRecord({ pin, newbornContextRow, cleanPinId });
  const masterDecoded = isWireDecoded(masterRecord);
  const sharedMasterTitle = masterRecord?.title ? decodeWireTextOnce(masterRecord.title, masterDecoded) : decodeOptionalText(pin?.title || '');
  const sharedMasterBoard = masterRecord?.board_name ? decodeWireTextOnce(masterRecord.board_name, masterDecoded) : decodeOptionalText(pin?.board_name || '');
  const sharedMasterDomain = toSafePrimitiveString(masterRecord?.domain || pin?.domain || '');
  const sharedMasterDest = masterRecord?.destination_url || sanitizeDestinationUrl(pin?.destination_url || '');
  const sharedMasterImage = masterRecord?.image_url || sanitizeHttpUrl(pin?.image_url || '', { allowRelative: false });
  const sharedMasterCreator = normalizePinterestUsername(masterRecord?.creator_username || pin?.creator_username || '');

  const hubSerpRows = (Array.isArray(serpRows) ? serpRows : []).map((k) => markWireDecoded({
    ...k,
    pin_id: cleanPinId,
    ...(k.keyword_name ? { keyword_name: decodeOptionalText(k.keyword_name) } : {}),
    title: sharedMasterTitle,
    domain: sharedMasterDomain,
    destination_url: sharedMasterDest,
    image_url: sharedMasterImage,
    ...(k.metadata ? { metadata: sanitizeDossierSnapMeta(k.metadata) } : {}),
    creator_username: sharedMasterCreator,
    board_name: sharedMasterBoard,
    dominant_color: masterRecord?.dominant_color || pin?.dominant_color || null,
    visual_annotations: Array.isArray(masterRecord?.visual_annotations) ? masterRecord.visual_annotations : [],
    creation_method: masterRecord?.creation_method || pin?.creation_method || null,
    created_at_pinterest: masterRecord?.created_at_pinterest || pin?.created_at_pinterest || null
  }));

  const masterMetaObj = (masterRecord?.metadata && typeof masterRecord.metadata === 'object' && !Array.isArray(masterRecord.metadata) && isWireDecoded(masterRecord.metadata))
    ? masterRecord.metadata
    : normalizeMetadata(masterRecord?.metadata);
  const masterTags = normalizeVisualAnnotations(masterRecord?.visual_annotations);
  const unionSet = new Set();
  for (const tag of masterTags) {
    if (tag && typeof tag === 'string' && tag.trim()) unionSet.add(tag.trim());
  }
  if (unionSet.size === 0) {
    for (const tag of normalizeVisualAnnotations(newbornContextRow?.visual_annotations)) {
      if (tag && typeof tag === 'string' && tag.trim()) unionSet.add(tag.trim());
    }
    for (const tag of normalizeVisualAnnotations(masterMetaObj?.visual_annotations)) {
      if (tag && typeof tag === 'string' && tag.trim()) unionSet.add(tag.trim());
    }
    for (const rowItem of hubSerpRows) {
      for (const tag of normalizeVisualAnnotations(rowItem.visual_annotations)) {
        if (tag && typeof tag === 'string' && tag.trim()) unionSet.add(tag.trim());
      }
    }
  }

  if (!masterRecord && hubSerpRows.length > 0 && (hubSerpRows[0].title || hubSerpRows[0].image_url || Number(hubSerpRows[0].save_count) > 0)) {
    const topRow = hubSerpRows[0];
    const resolvedHubMethod = resolveBestCanonicalMethod([topRow.creation_method], { isHydrated: true });
    masterRecord = markWireDecoded({
      pin_id: topRow.pin_id,
      title: topRow.title || '',
      domain: topRow.domain || '',
      destination_url: topRow.destination_url || '',
      image_url: topRow.image_url,
      creator_username: topRow.creator_username || '',
      board_name: topRow.board_name || '',
      save_count: topRow.save_count ?? null,
      repin_count: topRow.repin_count ?? null,
      daily_save_velocity: topRow.daily_save_velocity ?? null,
      dominant_color: topRow.dominant_color || '#888888',
      alt_text: '',
      description: '',
      created_at_pinterest: topRow.created_at_pinterest || null,
      creation_method: resolvedHubMethod,
      visual_annotations: Array.from(unionSet),
      metadata: markWireDecoded({})
    });
  }

  const isCarousel = Boolean(
    pin?.is_carousel || masterRecord?.is_carousel || masterMetaObj.is_carousel || newbornContextRow?.is_carousel
  );
  const topSerpMeta = hubSerpRows[0]?.metadata && isWireDecoded(hubSerpRows[0].metadata)
    ? hubSerpRows[0].metadata
    : sanitizeDossierSnapMeta(hubSerpRows[0]?.metadata);
  const sanitizedMasterMeta = isWireDecoded(masterMetaObj)
    ? masterMetaObj
    : sanitizeDossierSnapMeta(masterMetaObj);
  const rawCreationMethod = resolveBestCanonicalMethod([
    masterRecord?.creation_method, sanitizedMasterMeta.creation_method, sanitizedMasterMeta.method,
    newbornContextRow?.raw_creation_method, topSerpMeta.creation_method, topSerpMeta.method, hubSerpRows[0]?.creation_method
  ], { isHydrated: true, isCarousel });
  const preIdeaCheck = isTrueIdeaPin({
    ...sanitizedMasterMeta, ...masterRecord,
    clean_domain: sharedMasterDomain, destination_url: sharedMasterDest,
    metadata: sanitizedMasterMeta
  });
  const resolvedCreationMethod = (['idea_pin', 'story_pin'].includes(String(rawCreationMethod || '').toLowerCase()) && !preIdeaCheck)
    ? (hasValidVideoSignal({ ...masterRecord, metadata: sanitizedMasterMeta }) ? 'video' : 'pinterest_platform')
    : rawCreationMethod;

  if (masterRecord) {
    if (!masterRecord.board_name) {
      const hubBoard = hubSerpRows.find((r) => r?.board_name && toSafePrimitiveString(r.board_name).trim())?.board_name;
      masterRecord.board_name = hubBoard || toSafePrimitiveString(sanitizedMasterMeta.board_name || '');
    }
    if (!masterRecord.alt_text) masterRecord.alt_text = toSafePrimitiveString(sanitizedMasterMeta.alt_text || '');
    if (!masterRecord.description) masterRecord.description = toSafePrimitiveString(sanitizedMasterMeta.description || '');
    if (!masterRecord.created_at_pinterest) {
      masterRecord.created_at_pinterest = sanitizedMasterMeta.created_at_pinterest || hubSerpRows[0]?.created_at_pinterest || null;
    }
    masterRecord.creation_method = resolvedCreationMethod;
    const cleanMeta = { ...sanitizedMasterMeta };
    delete cleanMeta.creation_method;
    delete cleanMeta.method;
    masterRecord.metadata = markWireDecoded(cleanMeta);
  }

  const finalVisualAnnotations = Array.from(unionSet)
    .map((t) => toSafePrimitiveString(t).trim())
    .filter((t) => t.length >= 2 && !/^not[\s-_]?given$/i.test(t))
    .slice(0, MAX_VISUAL_ANNOTATION_TAGS);

  return {
    masterRecord,
    hubSerpRows,
    masterTags,
    finalVisualAnnotations,
    isCarousel,
    topSerpMeta,
    sanitizedMasterMeta,
    resolvedCreationMethod
  };
}

export function computeDossierVelocityMetrics({
  masterRecord,
  dailyRows,
  hubSerpRows,
  anchorIso,
  isTombstoned = false,
  dbTodayUtc = null,
  referenceNow = null
}) {
  const pickNullableNum = (...vals) => {
    const nums = vals.filter((v) => v !== null && v !== undefined && String(v).trim() !== '' && Number.isFinite(Number(v))).map(Number);
    return nums.length > 0 ? Math.max(0, ...nums) : null;
  };
  const byDayDesc = buildPostAnchorDailySeries(dailyRows);
  const distinctDays = byDayDesc.length;
  const isDay1Baseline = distinctDays <= 1;
  const latestSnapDateStr = byDayDesc[0]?.snapshot_date || (dailyRows[0]?.snapshot_date ? String(dailyRows[0].snapshot_date).slice(0, 10) : null);
  const latestSnapMs = latestSnapDateStr ? Date.parse(`${latestSnapDateStr}T00:00:00Z`) : NaN;
  const explicitRefDateStr = formatUtcDate(referenceNow) || formatUtcDate(dbTodayUtc);
  let refUtcDateStr = explicitRefDateStr;
  if (!refUtcDateStr) {
    const candidates = [
      formatUtcDate(masterRecord?.last_scraped_at),
      formatUtcDate(masterRecord?.updated_at),
      formatUtcDate(resolveLatestSerpCrawledAt(hubSerpRows)),
      formatUtcDate(hubSerpRows[0]?.updated_at),
      latestSnapDateStr
    ].filter(Boolean);
    refUtcDateStr = candidates.sort().at(-1) || null;
  }
  const refNowMs = refUtcDateStr ? Date.parse(`${refUtcDateStr}T00:00:00Z`) : Date.now();
  const anchorMs = anchorIso ? Date.parse(`${anchorIso}T00:00:00Z`) : NaN;
  const earliestSnapDateStr = byDayDesc.length > 0 ? byDayDesc[byDayDesc.length - 1].snapshot_date : null;
  const earliestSnapMs = earliestSnapDateStr ? Date.parse(`${earliestSnapDateStr}T00:00:00Z`) : NaN;
  const effectiveStartMs = (Number.isFinite(anchorMs) && Number.isFinite(earliestSnapMs))
    ? Math.max(anchorMs, earliestSnapMs)
    : (Number.isFinite(earliestSnapMs) ? earliestSnapMs : anchorMs);
  const latestRefMs = Number.isFinite(latestSnapMs) ? latestSnapMs : (Number.isFinite(refNowMs) ? refNowMs : Date.now());
  const wsElapsedDays = (Number.isFinite(effectiveStartMs) && Number.isFinite(latestRefMs))
    ? Math.max(0, Math.floor((latestRefMs - effectiveStartMs) / 86400000))
    : null;

  const pinCreatedAt = masterRecord?.created_at_pinterest || byDayDesc.find((d) => d.created_at_pinterest)?.created_at_pinterest || null;
  const creativeSaves = pickNullableNum(masterRecord?.save_count, hubSerpRows[0]?.save_count, byDayDesc[0]?.save_count);
  const creativeRepins = pickNullableNum(masterRecord?.repin_count, hubSerpRows[0]?.repin_count, byDayDesc[0]?.repin_count);
  const saveDaysDesc = byDayDesc.filter((d) => d.save_count !== null);
  const repinDaysDesc = byDayDesc.filter((d) => d.repin_count !== null);

  const isSaveStale24h = Boolean(
    saveDaysDesc.length >= 2 && refUtcDateStr && diffUtcDaysStr(refUtcDateStr, saveDaysDesc[0].snapshot_date) > MAX_24H_VELOCITY_STALENESS_DAYS
  );
  const isRepinStale24h = Boolean(
    repinDaysDesc.length >= 2 && refUtcDateStr && diffUtcDaysStr(refUtcDateStr, repinDaysDesc[0].snapshot_date) > MAX_24H_VELOCITY_STALENESS_DAYS
  );
  const isTrajectoryStale24h = isSaveStale24h;

  const {
    resolvedDailySaveVelocity,
    resolvedDeltaSaves24h,
    resolvedDailyRepinVelocity,
    resolvedDeltaRepins24h
  } = (!isTombstoned && !isDay1Baseline)
    ? compute24hSaveAndRepinVelocities({
        saveDaysDesc,
        repinDaysDesc,
        creativeSaves,
        creativeRepins,
        pinCreatedAt,
        isSaveStale24h,
        isRepinStale24h
      })
    : {
        resolvedDailySaveVelocity: null,
        resolvedDeltaSaves24h: null,
        resolvedDailyRepinVelocity: null,
        resolvedDeltaRepins24h: null
      };

  const computeWindowGain = (windowDays = ROLLING_GAINS_7D_MIN_SPAN_DAYS) => computeSaveWindowGain(windowDays, {
    isTombstoned,
    isDay1Baseline,
    saveDaysDesc,
    wsElapsedDays,
    creativeSaves,
    pinCreatedAt,
    referenceDate: refUtcDateStr
  });

  return {
    pickNullableNum,
    isDay1Baseline,
    isTrajectoryStale24h,
    isRepinStale24h,
    computeWindowGain,
    resolvedDailySaveVelocity,
    resolvedDailyRepinVelocity,
    resolvedDeltaSaves24h,
    resolvedDeltaRepins24h
  };
}

export function buildDossierRelatedPinsPayload(relatedPinsContext, cleanPinId) {
  const emptyRelated = buildEmptyRelatedPinsContext(cleanPinId);
  const relatedRaw = relatedPinsContext || emptyRelated;
  return {
    seed_status: relatedRaw.seed_status || 'not_seeded',
    last_crawled_at: relatedRaw.last_crawled_at || null,
    total_related_pins: Number(relatedRaw.total_related_pins || 0),
    filtered_total: Number(relatedRaw.filtered_total ?? relatedRaw.total_related_pins ?? 0),
    fresh_30d_count: Number(relatedRaw.fresh_30d_count ?? relatedRaw.summary?.fresh_30d_count ?? 0),
    launch_url: relatedRaw.launch_url || `/api/pins/${cleanPinId}/related-pins/crawl`,
    summary: relatedRaw.summary || emptyRelated.summary,
    arbitrage_summary: null,
    nodes: Array.isArray(relatedRaw.nodes) ? relatedRaw.nodes : [],
    reverse_edges: Array.isArray(relatedRaw.reverse_edges) ? relatedRaw.reverse_edges : []
  };
}

export function postProcessSanitizedDossier(sanitized, range) {
  if (sanitized?.creative) {
    const repinStale = Boolean(sanitized.creative._repinStale24h);
    if ('_trajectoryStale24h' in sanitized.creative) {
      delete sanitized.creative._trajectoryStale24h;
    }
    if ('_repinStale24h' in sanitized.creative) {
      delete sanitized.creative._repinStale24h;
    }
    const isDeleted = Boolean(sanitized.creative.is_deleted === true || isPinTombstoned(sanitized.creative));
    const headRow = Array.isArray(sanitized?.trajectory?.daily_rows) ? sanitized.trajectory.daily_rows[0] : null;
    if (isDeleted) {
      sanitized.creative.is_deleted = true;
      sanitized.creative.daily_save_velocity = null;
      sanitized.creative.daily_repin_velocity = null;
      sanitized.creative.delta_saves_24h = null;
      sanitized.creative.delta_repins_24h = null;
      sanitized.creative.gains_7d = null;
    } else if (!sanitized.trajectory?.is_day1_baseline && headRow) {
      if (headRow.is_hydration_jump) {
        sanitized.creative.daily_save_velocity = 0;
        sanitized.creative.daily_repin_velocity = 0;
        if (sanitized.creative.delta_saves_24h !== null) sanitized.creative.delta_saves_24h = 0;
        if (sanitized.creative.delta_repins_24h !== null) sanitized.creative.delta_repins_24h = 0;
      } else if (repinStale) {
        sanitized.creative.daily_repin_velocity = null;
        sanitized.creative.delta_repins_24h = null;
      } else if (headRow.is_repin_hydration_jump) {
        sanitized.creative.daily_repin_velocity = 0;
        if (sanitized.creative.delta_repins_24h !== null) sanitized.creative.delta_repins_24h = 0;
      } else if (headRow.daily_repin_velocity !== null && headRow.daily_repin_velocity !== undefined && Number.isFinite(Number(headRow.daily_repin_velocity))) {
        sanitized.creative.daily_repin_velocity = Number(headRow.daily_repin_velocity);
      }
    }
  }

  if (Array.isArray(sanitized?.trajectory?.daily_rows)) {
    const projectedRows = sanitized.trajectory.daily_rows.map(projectCanonicalDailyRow);
    const rangeDays = parseRangeDays(range);
    sanitized.trajectory = {
      ...sanitized.trajectory,
      daily_rows: rangeDays ? sliceDailyRowsByRange(projectedRows, rangeDays) : projectedRows
    };
  }

  return sanitized;
}
