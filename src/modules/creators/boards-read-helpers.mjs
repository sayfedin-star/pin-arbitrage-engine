/**
 * src/modules/creators/boards-read-helpers.mjs
 *
 * Synthetic board ID/slug helpers, rollup aggregation, sorting, and wire formatting
 * for creator boards read services.
 */

import crypto from 'node:crypto';
import { decodeHtmlEntities, toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { sanitizeHttpUrl, decodeWireBoardVase } from '../../domain/wire-sanitizer.mjs';
import { computeBoardAgeDays } from './creator-detail-summary.mjs';

const VALID_BOARD_SORTS = new Set(['growing_7d', 'saves_desc', 'repins_desc', 'age_asc', 'pins_desc']);

export const sanitizeBoardUrl = (raw) => sanitizeHttpUrl(toSafePrimitiveString(raw), { allowRelative: true }) || null;
export const sanitizeBoardCoverUrl = (raw) => sanitizeHttpUrl(toSafePrimitiveString(raw), { allowRelative: false }) || null;

export function generateSyntheticBoardId(competitorId, boardName) {
  const norm = String(boardName || 'General').trim().toLowerCase();
  const hash = crypto.createHash('md5').update(`${competitorId}:${norm}`).digest('hex').slice(0, 16);
  return `cb-${hash}`;
}

export function extractBoardSlug(boardUrl = '', boardName = '') {
  const rawUrl = String(boardUrl || '').trim();
  if (rawUrl) {
    let pathname = rawUrl;
    if (rawUrl.startsWith('http')) {
      try { pathname = new URL(rawUrl).pathname; } catch (_urlErr) { pathname = ''; }
    }
    const parts = pathname.split('/').filter(Boolean);
    if (parts.length >= 2) {
      try { return decodeURIComponent(parts[1]).trim(); } catch (_decErr) { return parts[1].trim(); }
    }
  }
  return String(boardName || '')
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '');
}

function toNullableMetric(val) {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

function cmpDescNullsLast(aVal, bVal) {
  const aNull = aVal === null || aVal === undefined;
  const bNull = bVal === null || bVal === undefined;
  if (aNull && bNull) return 0;
  if (aNull) return 1;
  if (bNull) return -1;
  return bVal - aVal;
}

export function sortBoardList(boards, sortMode) {
  const mode = VALID_BOARD_SORTS.has(sortMode) ? sortMode : 'pins_desc';
  return [...boards].sort((a, b) => {
    if (mode === 'growing_7d') {
      const diff = cmpDescNullsLast(a.saves_gain_last_sweep, b.saves_gain_last_sweep);
      if (diff !== 0) return diff;
      const repDiff = cmpDescNullsLast(a.repins_gain_last_sweep, b.repins_gain_last_sweep);
      if (repDiff !== 0) return repDiff;
      const pinDeltaDiff = cmpDescNullsLast(a.pin_count_delta, b.pin_count_delta);
      if (pinDeltaDiff !== 0) return pinDeltaDiff;
      return cmpDescNullsLast(a.total_saves, b.total_saves) || ((b.pin_count || 0) - (a.pin_count || 0));
    }
    if (mode === 'saves_desc') {
      const diff = cmpDescNullsLast(a.total_saves, b.total_saves);
      return diff !== 0 ? diff : ((b.pin_count || 0) - (a.pin_count || 0));
    }
    if (mode === 'repins_desc') {
      const diff = cmpDescNullsLast(a.total_repins, b.total_repins);
      return diff !== 0 ? diff : (cmpDescNullsLast(a.total_saves, b.total_saves) || ((b.pin_count || 0) - (a.pin_count || 0)));
    }
    if (mode === 'age_asc') {
      const aAge = a.board_age_days === null || a.board_age_days === undefined ? Number.MAX_SAFE_INTEGER : a.board_age_days;
      const bAge = b.board_age_days === null || b.board_age_days === undefined ? Number.MAX_SAFE_INTEGER : b.board_age_days;
      return aAge !== bAge ? aAge - bAge : (cmpDescNullsLast(a.total_saves, b.total_saves) || ((b.pin_count || 0) - (a.pin_count || 0)));
    }
    const diff = (b.pin_count || 0) - (a.pin_count || 0);
    return diff !== 0 ? diff : cmpDescNullsLast(a.total_saves, b.total_saves);
  });
}

export function aggregateAndFormatBoards({
  numericId,
  cleanUser,
  effectiveFullSweep,
  storedBoards,
  rawBoards,
  boardDynamicRows,
  board24hRows,
  wsMetricsBoardRows
}) {
  const boardRollupByBoardId = new Map();
  for (const r of (Array.isArray(boardDynamicRows) ? boardDynamicRows : [])) {
    if (r?.board_id) {
      const indexedCnt = Number(r.indexed_pin_count || 0);
      const dynSaves = toNullableMetric(r.dynamic_total_saves);
      const dynRepins = toNullableMetric(r.dynamic_total_repins);
      const saveHydratedCnt = r.save_hydrated_count !== undefined
        ? Number(r.save_hydrated_count || 0)
        : (dynSaves !== null ? indexedCnt : 0);
      boardRollupByBoardId.set(String(r.board_id), {
        indexed_pin_count: indexedCnt,
        dynamic_total_saves: saveHydratedCnt > 0 ? dynSaves : null,
        dynamic_total_repins: dynRepins,
        save_hydrated_count: saveHydratedCnt,
        repin_hydrated_count: Number(r.repin_hydrated_count || 0),
        velocity_pin_count: 0,
        gain_24h: null
      });
    }
  }
  for (const r of (Array.isArray(board24hRows) ? board24hRows : [])) {
    if (!r?.board_id) continue;
    const key = String(r.board_id);
    const prev = boardRollupByBoardId.get(key);
    const rawG24 = toNullableMetric(r.gain_24h);
    const velPinCnt = r.velocity_pin_count !== undefined
      ? Number(r.velocity_pin_count || 0)
      : (rawG24 !== null ? 1 : 0);
    const parsedGain24h = (velPinCnt > 0 && rawG24 !== null) ? Math.round(rawG24) : null;
    const fallbackIndexed = Number(r.indexed_pin_count || 0);
    const fallbackSaves = toNullableMetric(r.dynamic_total_saves);
    const fallbackSaveHyd = r.save_hydrated_count !== undefined
      ? Number(r.save_hydrated_count || 0)
      : (fallbackSaves !== null ? fallbackIndexed : 0);
    boardRollupByBoardId.set(key, {
      indexed_pin_count: prev ? prev.indexed_pin_count : fallbackIndexed,
      dynamic_total_saves: prev ? prev.dynamic_total_saves : (fallbackSaveHyd > 0 ? fallbackSaves : null),
      dynamic_total_repins: prev ? prev.dynamic_total_repins : toNullableMetric(r.dynamic_total_repins),
      save_hydrated_count: prev ? prev.save_hydrated_count : fallbackSaveHyd,
      repin_hydrated_count: prev ? prev.repin_hydrated_count : Number(r.repin_hydrated_count || 0),
      velocity_pin_count: velPinCnt,
      gain_24h: parsedGain24h
    });
  }
  const wsBoardRollupByBoardId = new Map();
  for (const r of (Array.isArray(wsMetricsBoardRows) ? wsMetricsBoardRows : [])) {
    if (r?.board_id && Number(r.indexed_pin_count || 0) > 0) {
      const wsIndexed = Number(r.indexed_pin_count || 0);
      const wsSaves = toNullableMetric(r.ws_total_saves);
      const wsRepins = toNullableMetric(r.ws_total_repins);
      const wsSaveHyd = r.save_hydrated_count !== undefined
        ? Number(r.save_hydrated_count || 0)
        : (wsSaves !== null ? wsIndexed : 0);
      wsBoardRollupByBoardId.set(String(r.board_id), {
        indexed_pin_count: wsIndexed,
        ws_total_saves: wsSaveHyd > 0 ? wsSaves : null,
        ws_total_repins: wsRepins,
        save_hydrated_count: wsSaveHyd,
        repin_hydrated_count: Number(r.repin_hydrated_count || 0)
      });
    }
  }

  let boards = Array.isArray(storedBoards) ? [...storedBoards] : [];
  if (boards.length === 0) {
    const existingNames = new Set();
    for (const b of (Array.isArray(rawBoards) ? rawBoards : [])) {
      const rawName = String(b.name || '').trim();
      const decodedName = decodeHtmlEntities(rawName).trim();
      const norm = decodedName.toLowerCase();
      if (norm && !existingNames.has(norm)) {
        existingNames.add(norm);
        const rawG24 = toNullableMetric(b.gain_24h);
        const rawVelCnt = b.velocity_pin_count !== undefined
          ? Number(b.velocity_pin_count || 0)
          : (rawG24 !== null ? 1 : 0);
        boards.push({
          id: boards.length + 1,
          competitor_id: numericId,
          board_id: generateSyntheticBoardId(numericId, decodedName),
          name: rawName,
          url: `https://www.pinterest.com/${cleanUser || 'pin'}/${encodeURIComponent(decodedName.toLowerCase().replace(/\s+/g, '-'))}/`,
          pin_count: Number(b.pin_count || 0),
          follower_count: Number(b.follower_count || 0),
          section_count: 0,
          total_saves: toNullableMetric(b.total_saves),
          total_repins: toNullableMetric(b.total_repins),
          saves_gain_last_sweep: 0,
          repins_gain_last_sweep: 0,
          pins_gain_last_sweep: 0,
          gain_24h: (rawVelCnt > 0 && rawG24 !== null) ? Math.round(rawG24) : null,
          last_pinned_at: b.last_pinned_at || null,
          board_created_at: b.board_created_at || null,
          created_at: b.board_created_at || null,
          last_swept_at: null,
          _from_raw_rollup: true,
          metadata: {}
        });
      }
    }
  }

  const uniqueBoardMap = new Map();
  for (const b of boards) {
    const decodedName = decodeHtmlEntities(toSafePrimitiveString(b.name)).trim();
    const norm = decodedName.toLowerCase();
    if (!norm) continue;
    const existing = uniqueBoardMap.get(norm);
    if (!existing) {
      uniqueBoardMap.set(norm, { ...b, name: decodedName });
    } else {
      const isCurAuthentic = !toSafePrimitiveString(b.board_id).startsWith('cb-');
      const isExistingAuthentic = !toSafePrimitiveString(existing.board_id).startsWith('cb-');
      if ((isCurAuthentic && !isExistingAuthentic) || (isCurAuthentic === isExistingAuthentic && (b.pin_count || 0) > (existing.pin_count || 0))) {
        uniqueBoardMap.set(norm, { ...b, name: decodedName });
      }
    }
  }

  return Array.from(uniqueBoardMap.values()).map((b) => {
    const meta = (typeof b.metadata === 'object' && b.metadata !== null) ? b.metadata : {};
    const boardCreatedAt = b.board_created_at || null;
    const extBoardId = toSafePrimitiveString(b.board_id);
    const dynamicRollup = boardRollupByBoardId.get(extBoardId) || null;
    const wsRollup = wsBoardRollupByBoardId.get(extBoardId) || null;
    const parsedBoardGain = toNullableMetric(b.gain_24h);
    const rawGain24h = b.gain_24h !== undefined
      ? (parsedBoardGain !== null ? Math.round(parsedBoardGain) : null)
      : (dynamicRollup?.gain_24h ?? null);
    const exposeSwept = effectiveFullSweep === true;
    const rawTotalSaves = toNullableMetric(b.total_saves);
    const rawTotalRepins = toNullableMetric(b.total_repins);
    const dynamicIndexed = dynamicRollup?.indexed_pin_count || 0;
    const isRawRollup = b._from_raw_rollup === true;
    const hasBoardSweepData = exposeSwept && Boolean(b.last_swept_at || dynamicIndexed > 0 || isRawRollup || (rawTotalSaves !== null && rawTotalSaves > 0) || (rawRepinsPositive(rawTotalRepins)));

    let effectiveSaves = null;
    let effectiveRepins = null;
    if (hasBoardSweepData) {
      if (dynamicIndexed > 0) {
        effectiveSaves = (dynamicRollup?.save_hydrated_count || 0) > 0 && dynamicRollup?.dynamic_total_saves !== null
          ? Math.max(dynamicRollup.dynamic_total_saves, rawTotalSaves ?? 0)
          : (rawTotalSaves !== null && rawTotalSaves > 0 ? rawTotalSaves : null);
        effectiveRepins = (dynamicRollup?.repin_hydrated_count || 0) > 0 && dynamicRollup?.dynamic_total_repins !== null
          ? Math.max(dynamicRollup.dynamic_total_repins, rawTotalRepins ?? 0)
          : (rawTotalRepins !== null && rawTotalRepins > 0 ? rawTotalRepins : null);
      } else {
        effectiveSaves = rawTotalSaves;
        effectiveRepins = rawTotalRepins;
      }
    } else if (!exposeSwept && wsRollup && wsRollup.indexed_pin_count > 0) {
      effectiveSaves = wsRollup.save_hydrated_count > 0 ? wsRollup.ws_total_saves : null;
      effectiveRepins = wsRollup.repin_hydrated_count > 0 ? wsRollup.ws_total_repins : null;
    }

    const gain24h = hasBoardSweepData ? rawGain24h : null;
    const indexedPinCount = exposeSwept ? dynamicIndexed : (wsRollup?.indexed_pin_count || 0);
    return {
      id: b.id, competitor_id: b.competitor_id, board_id: b.board_id,
      name: b.name || '',
      url: sanitizeBoardUrl(b.url),
      board_created_at: boardCreatedAt,
      board_age_days: computeBoardAgeDays(boardCreatedAt),
      created_at: b.created_at || boardCreatedAt, updated_at: b.updated_at || null,
      last_pinned_at: b.last_pinned_at || null,
      prev_last_pinned_at: b.prev_last_pinned_at || null,
      pin_count: Number(b.pin_count || 0),
      indexed_pin_count: indexedPinCount,
      follower_count: Number(b.follower_count || 0),
      section_count: Number(b.section_count ?? meta.section_count ?? 0),
      prev_pin_count: toNullableMetric(b.prev_pin_count),
      pin_count_delta: toNullableMetric(b.pin_count_delta),
      follower_count_delta: toNullableMetric(b.follower_count_delta),
      section_count_delta: toNullableMetric(b.section_count_delta),
      first_indexed_at: b.first_indexed_at || null,
      is_new_board: Boolean(b.is_new_board),
      last_metadata_synced_at: b.last_metadata_synced_at || null,
      total_saves: effectiveSaves,
      total_repins: effectiveRepins,
      saves_gain_last_sweep: hasBoardSweepData ? toNullableMetric(b.saves_gain_last_sweep) : null,
      repins_gain_last_sweep: hasBoardSweepData ? toNullableMetric(b.repins_gain_last_sweep) : null,
      pins_gain_last_sweep: hasBoardSweepData ? toNullableMetric(b.pins_gain_last_sweep) : null,
      last_swept_at: exposeSwept ? (b.last_swept_at || null) : null,
      gain_24h: gain24h, '24h_gain': gain24h,
      image_cover_url: sanitizeBoardCoverUrl(b.image_cover_url) || sanitizeBoardCoverUrl(meta.image_cover_url) || sanitizeBoardCoverUrl(meta.cover_url),
      board_vase: decodeWireBoardVase(Array.isArray(b.board_vase) && b.board_vase.length > 0 ? b.board_vase : meta.board_vase),
      description: decodeHtmlEntities(toSafePrimitiveString(b.description) || toSafePrimitiveString(meta.description))
    };
  });
}

function rawRepinsPositive(val) {
  return val !== null && val > 0;
}
